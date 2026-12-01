package com.whaleonebot.ui;

import android.text.InputType;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import com.whaleonebot.ContainerService;
import com.whaleonebot.HealthEventWriter;
import com.whaleonebot.remote.RemoteControlManager;

import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * [layer: shell-android] 「1 + N」独立平台检测专页（v1.2.27）。
 *
 * <p>统一骨架 + 平台专属特色，同时支持本机与远程 P2P 一致操控与处置：
 * <ul>
 *   <li>{@code qq}：QQ 连接态与快捷恢复 / 在线时长台账、-10004 测试观测与四象限 / 聊天与发送归一化报错 / 单群闸门与待对账；</li>
 *   <li>{@code bilibili}：B 站托管账号核验态 / Cookie 与风控跃迁 / 巡看·分享·评论·私信报错处置；</li>
 *   <li>{@code douyin}：抖音 Cookie 核验与保活状态 / 失效跃迁 / 浏览与作品解析报错处置；</li>
 *   <li>{@code ai_system}：AI 大模型·工具·插件·记忆执行错误处置 / 容器与进程崩溃（rc=137）/ 系统保活自检。</li>
 * </ul>
 */
final class PlatformMonitorScreen extends Screen {

    static final String SCOPE_QQ = "qq";
    static final String SCOPE_BILI = "bilibili";
    static final String SCOPE_DOUYIN = "douyin";
    static final String SCOPE_AI_SYSTEM = "ai_system";

    private final String scope;
    private LinearLayout content;
    private boolean loading = false;
    private boolean busy = false;
    private boolean includeResolved = false;
    private String expandedGroupKey = "";
    private String loadError = "";

    private HealthArchiveEngine.Report archiveReport;
    private Map<String, Object> groupedChatTree;

    PlatformMonitorScreen(AppShell shell, String scope) {
        super(shell);
        this.scope = (scope == null || scope.isEmpty()) ? SCOPE_QQ : scope;
    }

    private String titleOf() {
        if (SCOPE_BILI.equals(scope)) return "B 站 · 独立检测页";
        if (SCOPE_DOUYIN.equals(scope)) return "抖音 · 独立检测页";
        if (SCOPE_AI_SYSTEM.equals(scope)) return "AI 核心与容器 · 独立检测页";
        return "QQ · 独立检测页";
    }

    private String incidentPlatformFilter() {
        if (SCOPE_BILI.equals(scope)) return "bilibili";
        if (SCOPE_DOUYIN.equals(scope)) return "douyin";
        if (SCOPE_AI_SYSTEM.equals(scope)) return "agent";
        return "qq";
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
        final boolean remote = RemoteBridge.isRemote();
        final String pf = incidentPlatformFilter();
        final String stateFilter = includeResolved ? "" : "open";
        new Thread(() -> {
            HealthArchiveEngine.Report rep = null;
            Map<String, Object> grp = null;
            String err = "";
            try {
                if (remote) {
                    RemoteControlManager rm = RemoteBridge.mgr();
                    if (rm != null) {
                        JSONObject res = rm.callActiveRpc("health.archive",
                                new JSONObject().put("rangeDays", 7), 15000);
                        if (res != null && res.optBoolean("ok", false)) {
                            rep = HealthArchiveEngine.fromCompactJson(res.optString("archiveJson", ""));
                        }
                    }
                } else {
                    File dir = HealthEventWriter.healthDir(activity.getFilesDir());
                    rep = HealthArchiveEngine.loadFromDir(dir, 7, System.currentTimeMillis());
                }

                String apiPath = "api/incidents/grouped?platform=" + pf
                        + "&days=14&limit=50"
                        + (stateFilter.isEmpty() ? "" : "&state=" + stateFilter);
                Object obj = DashApi.json(activity, apiPath, 10000);
                grp = BotConfigJson.asObject(obj);
            } catch (Throwable ex) {
                err = ex.getMessage();
            }
            final HealthArchiveEngine.Report fRep = rep;
            final Map<String, Object> fGrp = grp;
            final String fErr = err;
            activity.runOnUiThread(() -> {
                loading = false;
                archiveReport = fRep;
                groupedChatTree = fGrp;
                loadError = fErr;
                render();
            });
        }, "whale-pf-monitor-" + scope).start();
    }

    private void render() {
        if (content == null) return;
        content.removeAllViews();

        content.addView(header(titleOf() + (RemoteBridge.isRemote() ? "（远程）" : "")),
                Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        LinearLayout top = Ui.row(activity);
        TextView globalBtn = Ui.button(activity, t, "全局检测中心", false);
        globalBtn.setOnClickListener(v -> shell.pushLoginHealth());
        TextView archiveBtn = Ui.button(activity, t, "全栈故障档案", false);
        archiveBtn.setOnClickListener(v -> shell.pushHealthArchive());
        TextView refBtn = Ui.button(activity, t, loading ? "刷新中…" : "刷新", true);
        Ui.enabled(refBtn, !loading);
        refBtn.setOnClickListener(v -> reload());
        top.addView(globalBtn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f));
        LinearLayout.LayoutParams aLp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        aLp.leftMargin = dp(6);
        top.addView(archiveBtn, aLp);
        LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 0.75f);
        rLp.leftMargin = dp(6);
        top.addView(refBtn, rLp);
        content.addView(top, mt(dp(Theme.S1)));

        if (loadError != null && !loadError.isEmpty()) {
            LinearLayout ec = Ui.addCard(content, activity, t, Theme.S2);
            ec.addView(Ui.text(activity, "读取部分数据异常：" + loadError, Theme.T_CAP, t.textSecondary));
        }

        // 统一骨架 1：平台实时状态与专属控制
        renderStatusSection();

        // 统一骨架 2：平台专属核心指标（QQ=在线台账/-10004观测/四象限；AI=容器自检与进程异常；B站抖音=会话跃迁）
        renderMetricsSection();

        // 统一骨架 3：本平台聊天与工具运行错误（接入改造后 incident-pilot 归一化聚合与处置闭环）
        renderChatIncidentsSection();

        // 统一骨架 4：本平台底层连接/生命周期事故（来自双轨 HealthArchiveEngine）
        renderLowLevelIncidentsSection();
    }

    // ================================================================ 1. 状态与操作

    private void renderStatusSection() {
        LinearLayout c = Ui.addCard(content, activity, t, Theme.S3);
        if (SCOPE_QQ.equals(scope)) {
            QqAuthState qq = host().qqAuthState();
            boolean contRun = host().containerRunning();
            boolean warn = qq.snapshotStale || !contRun || qq.isOfflineAlert()
                    || "degraded".equals(qq.phase) || qq.isMsfDisconnected() || qq.isSsoTicketInvalid();
            LinearLayout head = Ui.row(activity);
            head.addView(Ui.strong(activity, "1. QQ 通道实时状态", Theme.T_BODY, t.textPrimary),
                    new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            head.addView(Ui.pill(activity, t,
                    qq.snapshotStale ? "数据已过期·不知道" : qq.shortBadge(contRun),
                    warn ? Ui.TONE_WARN : Ui.TONE_OK), Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
            c.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            c.addView(Ui.text(activity,
                    qq.snapshotStale ? qq.snapshotNote() : qq.detailMessage(contRun),
                    Theme.T_CAP, t.textSecondary), mt(dp(4)));

            LinearLayout actRow = Ui.row(activity);
            TextView openQq = Ui.button(activity, t, "打开 QQ", true);
            openQq.setOnClickListener(v -> { host().startQqOnly(); host().toast("已请求打开 QQ（按有限模式安全拉起）"); });
            TextView stopQq = Ui.button(activity, t, "关闭 QQ", false);
            stopQq.setOnClickListener(v -> PromptSheet.showConfirm(activity, "关闭 QQ？",
                    "只停掉 QQ 进程，不影响容器与 Agent。", "关闭", () -> host().stopQqOnly(), "取消"));
            TextView recBtn = Ui.button(activity, t, "待对账", false);
            recBtn.setOnClickListener(v -> shell.pushReconcile());
            actRow.addView(openQq, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f));
            LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
            sLp.leftMargin = dp(6);
            actRow.addView(stopQq, sLp);
            LinearLayout.LayoutParams qLp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 0.9f);
            qLp.leftMargin = dp(6);
            actRow.addView(recBtn, qLp);
            c.addView(actRow, mt(dp(Theme.S2)));
        } else if (SCOPE_BILI.equals(scope)) {
            c.addView(Ui.strong(activity, "1. B 站托管账号状态", Theme.T_BODY, t.textPrimary));
            int n = 0;
            for (BotRegistry.Bot b : BotRegistry.list()) {
                for (BotRegistry.Binding row : b.bindings) {
                    if (!row.hostedBili()) continue;
                    n++;
                    if (n > 1) c.addView(Ui.divider(activity, t));
                    JSONObject bs = RemoteBridge.biliStatus(b.id, row.id);
                    String st = bs == null ? "stopped" : bs.optString("state", "stopped");
                    boolean ok = BiliPlatformState.verified(st, row.accountId, bs == null ? "" : bs.optString("selfId"));
                    LinearLayout r = Ui.row(activity);
                    r.addView(Ui.text(activity, b.name + " · UID " + row.accountId + " (" + st + ")",
                            Theme.T_CAP, t.textPrimary), new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
                    TextView btn = Ui.button(activity, t, ok ? "热重启" : "去处理", false);
                    btn.setOnClickListener(v -> {
                        if (ok) {
                            RemoteBridge.restartBili(activity, b.id, row.id, row.peerId);
                            host().toast("已触发 B 站热重启");
                        } else {
                            shell.pushBiliAccounts(b.id, "start");
                        }
                    });
                    r.addView(btn, Ui.llp(WRAP_CONTENT, dp(38)));
                    c.addView(r, mt(dp(6)));
                }
            }
            if (n == 0) c.addView(Ui.text(activity, "尚未配置托管 B 站账号。", Theme.T_CAP, t.textTertiary), mt(dp(4)));
        } else if (SCOPE_DOUYIN.equals(scope)) {
            c.addView(Ui.strong(activity, "1. 抖音会话核验与保活状态", Theme.T_BODY, t.textPrimary));
            for (BotRegistry.Bot b : BotRegistry.list()) {
                DouyinSettings.SessionSummary dy = RemoteBridge.douyinSummary(activity, b.id);
                LinearLayout r = Ui.row(activity);
                String stText = !dy.saved ? "未登录" : dy.state + (dy.nickname.isEmpty() ? "" : " · " + dy.nickname);
                r.addView(Ui.text(activity, b.name + "：" + stText, Theme.T_CAP, t.textPrimary),
                        new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
                TextView btn = Ui.button(activity, t, dy.saved ? "立即核验" : "去登录", false);
                btn.setOnClickListener(v -> {
                    if (!dy.saved) { shell.pushDouyinPlatform(b.id, "start"); return; }
                    host().toast("正在只读核验抖音登录态…");
                    new Thread(() -> {
                        RemoteBridge.probeDouyin(activity, b.id);
                        activity.runOnUiThread(this::reload);
                    }, "pf-dy-probe").start();
                });
                r.addView(btn, Ui.llp(WRAP_CONTENT, dp(38)));
                c.addView(r, mt(dp(6)));
            }
        } else {
            KeepAliveInspector.Summary ks = KeepAliveInspector.inspect(activity);
            LinearLayout head = Ui.row(activity);
            head.addView(Ui.strong(activity, "1. 容器与保活自检仪", Theme.T_BODY, t.textPrimary),
                    new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            head.addView(Ui.pill(activity, t, ks.score + " 分 · " + ks.badge,
                    ks.score < 70 ? Ui.TONE_WARN : Ui.TONE_OK), Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
            c.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            for (KeepAliveInspector.CheckItem it : ks.items) {
                if (it.ok) continue;
                c.addView(Ui.text(activity, "⚠ " + it.title + "：" + it.detail, Theme.T_CAP,
                        t.dark ? 0xFFFF8A80 : 0xFFC62828), mt(dp(4)));
            }
            if (ks.passedCount == ks.totalCount) {
                c.addView(Ui.text(activity, "全部 " + ks.totalCount + " 项系统保活环境体检均已通过。",
                        Theme.T_CAP, t.textSecondary), mt(dp(4)));
            }
        }
    }

    // ================================================================ 2. 平台专属指标

    private void renderMetricsSection() {
        if (archiveReport == null) return;
        HealthArchiveEngine.Summary s = archiveReport.summary;
        if (SCOPE_QQ.equals(scope)) {
            LinearLayout c = Ui.addCard(content, activity, t, Theme.S2);
            c.addView(Ui.strong(activity, "2. QQ 在线时长台账 · 测试观测 · 静默四象限", Theme.T_BODY, t.textPrimary));
            kv(c, "双口径在线", "当前 " + (s.currentOnlineMs > 0 ? HealthArchiveEngine.fmtDuration(s.currentOnlineMs) : "未在线")
                    + " · 中位 " + HealthArchiveEngine.fmtDuration(s.medianOnlineMs)
                    + " · 最长 " + HealthArchiveEngine.fmtDuration(s.maxOnlineMs));
            kv(c, "静默四象限", "有来有回 " + s.silenceNoneCount
                    + " · 有入站零出站 " + s.silentNoReplyCount
                    + " · 疑似停滞 " + s.inboundStallCount
                    + " · 安静空闲 " + s.quietIdleCount);
            kv(c, "测试观测样本", "近 7 天疑似静默下线 " + s.totalSuspectedOffline + " 起 · 已人工标注 " + s.totalAnnotated + " 起");
        }
    }

    // ================================================================ 3. 聊天与工具错误（改造后 incident-pilot）

    private void renderChatIncidentsSection() {
        LinearLayout c = Ui.addCard(content, activity, t, Theme.S3);
        Map<String, Object> summary = groupedChatTree == null ? null : BotConfigJson.asObject(groupedChatTree.get("summary"));
        List<Object> groups = groupedChatTree == null ? null : BotConfigJson.asArray(groupedChatTree.get("groups"));
        List<Object> controls = groupedChatTree == null ? null : BotConfigJson.asArray(groupedChatTree.get("chatControls"));

        long openHits = summary == null ? 0L : (long) DashApi.num(summary, "openHits");
        long critHits = summary == null ? 0L : (long) DashApi.num(summary, "criticalHits");

        LinearLayout head = Ui.row(activity);
        head.addView(Ui.strong(activity,
                "3. " + (SCOPE_AI_SYSTEM.equals(scope) ? "AI 模型 / 工具 / 记忆运行错误" : "本平台聊天与工具报错"),
                Theme.T_BODY, t.textPrimary), new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        head.addView(Ui.pill(activity, t,
                groupedChatTree == null ? "未连运行端" : ("未解决 " + openHits + (critHits > 0 ? " · 严重 " + critHits : "")),
                critHits > 0 ? Ui.TONE_DANGER : (openHits > 0 ? Ui.TONE_WARN : Ui.TONE_OK)),
                Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        c.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 顶部处置栏：切换显示已解决 + 一键归档堆积 + QQ 严重错误一键去待对账
        LinearLayout bar = Ui.row(activity);
        TextView incBtn = Ui.button(activity, t, includeResolved ? "只看未处理" : "含已解决", false);
        incBtn.setOnClickListener(v -> { includeResolved = !includeResolved; reload(); });
        TextView clearBtn = Ui.button(activity, t, "一键归档当前堆积", openHits > 0);
        Ui.enabled(clearBtn, !busy && openHits > 0);
        clearBtn.setOnClickListener(v -> PromptSheet.showConfirm(
                activity,
                "一键归档本平台历史堆积？",
                "仅将未处理的旧报错统一标为「已确认已读」，完整历史数据零丢失保留，新出错照常弹出。",
                "确认归档",
                () -> postBulkTransition("acknowledge", "", "", "本平台历史堆积批量确认"),
                "取消"));
        bar.addView(incBtn, new LinearLayout.LayoutParams(0, dp(38), 1f));
        LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(0, dp(38), 1.3f);
        cLp.leftMargin = dp(6);
        bar.addView(clearBtn, cLp);
        c.addView(bar, mt(dp(Theme.S2)));

        // Q9 克制按需展示单群运行闸门：平时 0 占用，有受控群时才显示
        if (SCOPE_QQ.equals(scope) && controls != null && !controls.isEmpty()) {
            c.addView(Ui.divider(activity, t));
            c.addView(Ui.strong(activity, "受控群运行闸门（当前 " + controls.size() + " 个非 auto）",
                    Theme.T_CAP, t.textPrimary), mt(dp(4)));
            for (int i = 0; i < Math.min(controls.size(), 8); i++) {
                Map<String, Object> ctrl = BotConfigJson.asObject(controls.get(i));
                if (ctrl == null) continue;
                final String ck = DashApi.str(ctrl, "chatKey", "");
                String mode = DashApi.str(ctrl, "mode", "auto");
                LinearLayout cr = Ui.row(activity);
                cr.addView(Ui.text(activity, DashKit.chatLabel(ck) + " [" + mode + "]", Theme.T_CAP, t.textSecondary),
                        new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
                TextView resetBtn = Ui.button(activity, t, "恢复自动", false);
                resetBtn.setOnClickListener(v -> setChatControl(ck, "auto", "恢复自动处理"));
                cr.addView(resetBtn, Ui.llp(WRAP_CONTENT, dp(34)));
                c.addView(cr, mt(dp(4)));
            }
        }

        if (groups == null || groups.isEmpty()) {
            c.addView(Ui.text(activity,
                    groupedChatTree == null ? "暂时连不上运行端接口，无法读取聊天运行错误。" : "本平台暂无待处理的聊天或工具错误。",
                    Theme.T_CAP, t.textTertiary), mt(dp(Theme.S2)));
            return;
        }

        for (int i = 0; i < Math.min(groups.size(), 30); i++) {
            Map<String, Object> g = BotConfigJson.asObject(groups.get(i));
            if (g == null) continue;
            c.addView(Ui.divider(activity, t));
            addGroupedChatIncidentRow(c, g);
        }
    }

    private void addGroupedChatIncidentRow(LinearLayout parent, final Map<String, Object> g) {
        final String gKey = DashApi.str(g, "groupKey", "");
        final String semCode = DashApi.str(g, "semanticCode", "");
        final String src = DashApi.str(g, "source", "");
        final String sev = DashApi.str(g, "severity", "error");
        final String state = DashApi.str(g, "state", "open");
        final String titleZh = DashApi.str(g, "titleZh", semCode);
        final String adviceZh = DashApi.str(g, "adviceZh", "");
        final String latestMsg = DashApi.str(g, "latestMessage", "");
        final String latestId = DashApi.str(g, "latestId", "");
        long totalHits = (long) DashApi.num(g, "totalHits");
        long lastAt = (long) DashApi.num(g, "lastAt");
        final boolean open = gKey.equals(expandedGroupKey);

        LinearLayout box = Ui.column(activity);
        box.setPadding(0, dp(6), 0, dp(6));
        box.setClickable(true);
        box.setOnClickListener(v -> {
            expandedGroupKey = open ? "" : gKey;
            render();
        });

        LinearLayout head = Ui.row(activity);
        head.addView(Ui.strong(activity, (open ? "▾ " : "▸ ") + titleZh, Theme.T_CAP, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        int tone = "critical".equals(sev) ? Ui.TONE_DANGER : ("warning".equals(sev) || "error".equals(sev) ? Ui.TONE_WARN : Ui.TONE_NEUTRAL);
        head.addView(Ui.pill(activity, t, sev + " · ×" + totalHits, tone), Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        box.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        box.addView(Ui.text(activity,
                semCode + " · src=" + src + " · " + state + " · " + HealthArchiveEngine.fmtTime(lastAt),
                Theme.T_CAP, t.textSecondary), mt(dp(2)));
        if (!latestMsg.isEmpty()) {
            box.addView(Ui.text(activity, latestMsg, Theme.T_CAP, t.textPrimary), mt(dp(3)));
        }

        if (open) {
            if (!adviceZh.isEmpty()) {
                box.addView(Ui.text(activity, "建议操作：" + adviceZh, Theme.T_CAP, t.textSecondary), mt(dp(4)));
            }
            List<Object> cks = BotConfigJson.asArray(g.get("chatKeys"));
            final String firstChat = (cks != null && !cks.isEmpty()) ? String.valueOf(cks.get(0)) : "";
            if (!firstChat.isEmpty()) {
                box.addView(Ui.text(activity, "涉及会话：" + DashKit.chatLabel(firstChat)
                        + (cks.size() > 1 ? " 等 " + cks.size() + " 个" : ""), Theme.T_CAP, t.textTertiary), mt(dp(2)));
            }

            // 处置按钮行：确认已读 / 标记已解决 / 强制放行群或去待对账（Q8/Q9）
            LinearLayout r1 = Ui.row(activity);
            TextView ackBtn = Ui.button(activity, t, "确认整组", false);
            ackBtn.setOnClickListener(v -> postBulkTransition("acknowledge", semCode, src, "已确认同类错误"));
            TextView resBtn = Ui.button(activity, t, "解决/忽略整组", true);
            resBtn.setOnClickListener(v -> postBulkTransition("resolve", semCode, src, "管理员在检测中心解决/忽略"));
            r1.addView(ackBtn, new LinearLayout.LayoutParams(0, dp(36), 1f));
            LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(0, dp(36), 1.2f);
            rlp.leftMargin = dp(6);
            r1.addView(resBtn, rlp);
            box.addView(r1, mt(dp(6)));

            if (SCOPE_QQ.equals(scope) && ("critical".equals(sev) || !firstChat.isEmpty())) {
                LinearLayout r2 = Ui.row(activity);
                if ("critical".equals(sev)) {
                    TextView recBtn = Ui.button(activity, t, "前往待对账解锁 →", false);
                    recBtn.setOnClickListener(v -> shell.pushReconcile());
                    r2.addView(recBtn, new LinearLayout.LayoutParams(0, dp(36), 1f));
                }
                if (!firstChat.isEmpty()) {
                    TextView blkBtn = Ui.button(activity, t, "暂停该群", false);
                    blkBtn.setOnClickListener(v -> setChatControl(firstChat, "blocked", "检测中心手动暂停：" + semCode));
                    LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(0, dp(36), 0.9f);
                    if (r2.getChildCount() > 0) blp.leftMargin = dp(6);
                    r2.addView(blkBtn, blp);

                    TextView goBtn = Ui.button(activity, t, "强制放行", false);
                    goBtn.setOnClickListener(v -> setChatControl(firstChat, "continue", "检测中心手动强制放行"));
                    LinearLayout.LayoutParams glp = new LinearLayout.LayoutParams(0, dp(36), 0.9f);
                    glp.leftMargin = dp(6);
                    r2.addView(goBtn, glp);
                }
                if (r2.getChildCount() > 0) box.addView(r2, mt(dp(4)));
            }

            List<Object> samples = BotConfigJson.asArray(g.get("samples"));
            if (samples != null && !samples.isEmpty()) {
                box.addView(Ui.strong(activity, "最近样本（" + samples.size() + "）", Theme.T_CAP, t.textPrimary), mt(dp(6)));
                for (int k = 0; k < samples.size(); k++) {
                    Map<String, Object> sp = BotConfigJson.asObject(samples.get(k));
                    if (sp == null) continue;
                    String sLine = HealthArchiveEngine.fmtTime((long) DashApi.num(sp, "lastAt"))
                            + (DashApi.str(sp, "chatKey", "").isEmpty() ? "" : (" [" + DashKit.chatLabel(DashApi.str(sp, "chatKey", "")) + "]"))
                            + " · " + DashApi.str(sp, "message", "");
                    box.addView(Ui.text(activity, sLine, Theme.T_CAP, t.textSecondary), mt(dp(2)));
                }
            }
            if (!latestId.isEmpty() && "open".equals(state)) {
                box.addView(Ui.text(activity, "最新记录 ID：" + latestId, Theme.T_CAP, t.textTertiary), mt(dp(2)));
            }
        }
        parent.addView(box, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
    }

    // ================================================================ 4. 底层双轨档案（按平台过滤）

    private void renderLowLevelIncidentsSection() {
        if (archiveReport == null) return;
        List<HealthArchiveEngine.Incident> matched = new ArrayList<>();
        for (HealthArchiveEngine.Incident it : archiveReport.incidents) {
            if (matchesScopeArchive(it)) matched.add(it);
        }
        LinearLayout c = Ui.addCard(content, activity, t, Theme.S2);
        c.addView(Ui.strong(activity, "4. 本平台底层连接/生命周期事故（近 7 天 " + matched.size() + " 起）",
                Theme.T_BODY, t.textPrimary));
        if (matched.isEmpty()) {
            c.addView(Ui.text(activity, "近 7 天暂无本平台底层下线/进程/状态跃迁事故。", Theme.T_CAP, t.textTertiary), mt(dp(4)));
            return;
        }
        for (int i = 0; i < Math.min(matched.size(), 12); i++) {
            HealthArchiveEngine.Incident it = matched.get(i);
            c.addView(Ui.divider(activity, t));
            LinearLayout col = Ui.column(activity);
            col.setPadding(0, dp(4), 0, dp(4));
            col.setClickable(true);
            col.setOnClickListener(v -> shell.pushHealthArchive());
            col.addView(Ui.strong(activity, it.titleZh + " (" + it.rawCodeKey + " ×" + it.count + ")", Theme.T_CAP, t.textPrimary));
            col.addView(Ui.text(activity, HealthArchiveEngine.fmtTime(it.lastAt) + " · " + it.summaryDetail,
                    Theme.T_CAP, t.textSecondary), mt(dp(2)));
            c.addView(col, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        }
    }

    private boolean matchesScopeArchive(HealthArchiveEngine.Incident it) {
        if (SCOPE_QQ.equals(scope)) {
            return HealthArchiveEngine.DOMAIN_QQ_AUTH.equals(it.domain) || HealthArchiveEngine.DOMAIN_QQ_CHAT.equals(it.domain);
        }
        if (SCOPE_BILI.equals(scope)) {
            return HealthArchiveEngine.DOMAIN_PLATFORM.equals(it.domain) && it.code.startsWith("BILI");
        }
        if (SCOPE_DOUYIN.equals(scope)) {
            return HealthArchiveEngine.DOMAIN_PLATFORM.equals(it.domain) && it.code.startsWith("DOUYIN");
        }
        return HealthArchiveEngine.DOMAIN_PROCESS.equals(it.domain)
                || HealthArchiveEngine.DOMAIN_AGENT.equals(it.domain)
                || HealthArchiveEngine.DOMAIN_SYSTEM.equals(it.domain);
    }

    // ================================================================ 处置请求

    private void postBulkTransition(final String action, final String semanticCode,
                                    final String source, final String resolution) {
        if (busy) return;
        busy = true;
        new Thread(() -> {
            String body = "{}";
            try {
                body = new JSONObject()
                        .put("action", action)
                        .put("platform", incidentPlatformFilter())
                        .put("semanticCode", semanticCode)
                        .put("source", source)
                        .put("fromState", semanticCode.isEmpty() ? "open" : "")
                        .put("resolution", resolution)
                        .toString();
            } catch (Throwable ignored) {}
            DashApi.Resp resp = DashApi.post(DashApi.port(activity), "/api/incidents/bulk-transition", body, 12000);
            activity.runOnUiThread(() -> {
                busy = false;
                if (resp != null && resp.ok()) {
                    host().toast("处置成功（已实时刷新）");
                    reload();
                } else {
                    host().toast("操作失败：" + (resp == null ? "连不上运行端" : resp.reason()));
                }
            });
        }, "pf-inc-bulk").start();
    }

    private void setChatControl(final String chatKey, final String mode, final String reason) {
        if (busy || chatKey.isEmpty()) return;
        busy = true;
        new Thread(() -> {
            String body = "{}";
            try {
                body = new JSONObject()
                        .put("chatKey", chatKey)
                        .put("mode", mode)
                        .put("reason", reason)
                        .toString();
            } catch (Throwable ignored) {}
            DashApi.Resp resp = DashApi.post(DashApi.port(activity), "/api/incidents/chat-control", body, 10000);
            activity.runOnUiThread(() -> {
                busy = false;
                if (resp != null && resp.ok()) {
                    host().toast("会话闸门已更新为 " + mode);
                    reload();
                } else {
                    host().toast("设置失败：" + (resp == null ? "连不上运行端" : resp.reason()));
                }
            });
        }, "pf-chat-ctrl").start();
    }

    private void kv(LinearLayout parent, String k, String v) {
        LinearLayout row = Ui.row(activity);
        row.setPadding(0, dp(3), 0, dp(3));
        row.addView(Ui.text(activity, k, Theme.T_CAP, t.textSecondary), Ui.llp(dp(86), WRAP_CONTENT));
        row.addView(Ui.text(activity, v, Theme.T_CAP, t.textPrimary), new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        parent.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
    }

    private LinearLayout.LayoutParams mt(int top) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = top;
        return lp;
    }
}
