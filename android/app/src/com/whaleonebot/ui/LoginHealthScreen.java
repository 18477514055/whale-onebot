package com.whaleonebot.ui;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.provider.Settings;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import com.whaleonebot.ContainerService;
import com.whaleonebot.remote.RemoteControlManager;

import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * [layer: shell-android] 多平台（QQ / B 站 / 抖音）登录健康、网络防劫持、保活自检与四级重启统一中心。
 */
final class LoginHealthScreen extends Screen {

    private LinearLayout col;
    private TextView modePill;
    private TextView modeOffBtn;
    private TextView modeLimitedBtn;
    private TextView modeFullBtn;
    private TextView modeDescText;
    private TextView modeQuotaText;
    private TextView tuningToggleBtn;
    private TextView resetLimitedBtn;
    private LinearLayout tuningBox;
    private boolean tuningExpanded = false;
    private String lastProfileSig = "";

    private TextView netPill;
    private TextView netDetail;
    private TextView keepScoreText;
    private LinearLayout keepListBox;
    private LinearLayout platBox;
    private TextView recoverAllBtn;
    /** D290 静默时间线：容器（只读） */
    private LinearLayout timelineBox;
    private TextView timelinePill;
    /** 当前静默观测窗口提示（可调 + 留痕）。 */
    private TextView thrNote;
    /** 当前展开上下文的那条事件 key（tsWall|seq）；空串 = 全部收起。 */
    private String timelineOpenKey = "";
    private String lastSig = "";

    // D290 时间线只影响「显示多少」，不影响记录（writer 侧不做任何裁剪）。
    private static final int TIMELINE_MAX_GROUPS = 8;
    private static final int TIMELINE_MAX_ROWS = 5;
    private static final long TIMELINE_CONTEXT_MS = 5L * 60L * 1000L;

    LoginHealthScreen(AppShell shell) {
        super(shell);
    }

    @Override
    void build() {
        root.removeAllViews();
        ScrollView scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        root.addView(scroll, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        col = Ui.column(activity);
        col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));
        scroll.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        boolean remote = RemoteBridge.isRemote();
        col.addView(header("全局检测与系统保活中心" + (remote ? "（远程）" : "")), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 1. ★ 顶置核心卡：三档全局保活模式（关闭 / 有限[默认] / 全面[暂锁定置灰]）+ 可折叠详细精准调配
        LinearLayout modeCard = Ui.addCard(col, activity, t, Theme.S3);
        LinearLayout modeHead = Ui.row(activity);
        modeHead.addView(Ui.strong(activity, "全局保活模式", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        modePill = Ui.pill(activity, t, "有限（推荐默认）", Ui.TONE_NEUTRAL);
        modeHead.addView(modePill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        modeCard.addView(modeHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        LinearLayout modeRow = Ui.row(activity);
        modeOffBtn = Ui.button(activity, t, "关闭", false);
        modeOffBtn.setOnClickListener(v -> applyGlobalMode(KeepAliveProfile.MODE_OFF));
        modeLimitedBtn = Ui.button(activity, t, "有限 · 默认", true);
        modeLimitedBtn.setOnClickListener(v -> applyGlobalMode(KeepAliveProfile.MODE_LIMITED));
        modeFullBtn = Ui.button(activity, t, "全面 · 暂未开放", false);
        modeFullBtn.setAlpha(0.45f);
        modeFullBtn.setOnClickListener(v -> host().toast(
                "「全面」模式策略仍在打磨中，暂不对用户开放；请使用「有限」模式并在下方按需精准调配"));
        modeRow.addView(modeOffBtn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 0.9f));
        LinearLayout.LayoutParams ml2 = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1.1f);
        ml2.leftMargin = dp(Theme.S2);
        modeRow.addView(modeLimitedBtn, ml2);
        LinearLayout.LayoutParams ml3 = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1.2f);
        ml3.leftMargin = dp(Theme.S2);
        modeRow.addView(modeFullBtn, ml3);
        modeCard.addView(modeRow, topMargin(dp(Theme.S2)));

        modeDescText = Ui.text(activity, "", Theme.T_CAP, t.textSecondary);
        modeCard.addView(modeDescText, topMargin(dp(Theme.S2)));

        modeQuotaText = Ui.text(activity, "", Theme.T_CAP, t.textSecondary);
        modeCard.addView(modeQuotaText, topMargin(dp(4)));

        LinearLayout tuningActRow = Ui.row(activity);
        tuningToggleBtn = Ui.button(activity, t, "详细精准调配 ▾", false);
        tuningToggleBtn.setOnClickListener(v -> {
            tuningExpanded = !tuningExpanded;
            lastProfileSig = "";
            syncTuningVisibility();
            refresh();
        });
        resetLimitedBtn = Ui.button(activity, t, "恢复有限默认", false);
        resetLimitedBtn.setOnClickListener(v -> resetToLimitedDefaults());
        tuningActRow.addView(tuningToggleBtn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1.2f));
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 0.9f);
        rlp.leftMargin = dp(Theme.S2);
        tuningActRow.addView(resetLimitedBtn, rlp);
        modeCard.addView(tuningActRow, topMargin(dp(Theme.S2)));

        tuningBox = Ui.column(activity);
        tuningBox.setVisibility(View.GONE);
        modeCard.addView(tuningBox, topMargin(dp(Theme.S2)));

        // 1.5 「1+N」各平台独立检测入口卡（双向直达，实时呈现各平台未解决报错数）
        LinearLayout subMonCard = Ui.addCard(col, activity, t, Theme.S3);
        subMonCard.addView(Ui.strong(activity, "各平台独立检测页（点击深入专项排查与处置）", Theme.T_CARD, t.textPrimary));
        subMonCard.addView(Ui.text(activity,
                "全局中心汇总跨平台态势；各平台独立专页提供专属在线台账、测试观测、聊天报错处置闭环与待对账入口。",
                Theme.T_CAP, t.textSecondary), topMargin(dp(4)));
        platformMonitorBox = Ui.column(activity);
        subMonCard.addView(platformMonitorBox, topMargin(dp(Theme.S2)));

        // 2. 三平台在线健康与一键恢复卡
        LinearLayout platCard = Ui.addCard(col, activity, t, Theme.S3);
        LinearLayout platHead = Ui.row(activity);
        platHead.addView(Ui.strong(activity, "QQ · bilibili · 抖音 在线健康", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        platCard.addView(platHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        platBox = Ui.column(activity);
        platCard.addView(platBox, topMargin(dp(Theme.S2)));

        recoverAllBtn = Ui.button(activity, t, "一键恢复全部有效会话（不碰已过期/无凭据）", true);
        recoverAllBtn.setOnClickListener(v -> recoverAllValid());
        platCard.addView(recoverAllBtn, topMargin(dp(Theme.S3)));

        // 3. 手动控制与四级精细重启控制台
        LinearLayout rstCard = Ui.addCard(col, activity, t, Theme.S3);
        rstCard.addView(Ui.strong(activity, "手动控制与四级精细重启", Theme.T_CARD, t.textPrimary), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        rstCard.addView(Ui.text(activity, "日常优先使用「关闭 QQ / 打开 QQ」；L1/L2 不打断容器与 B 站。", Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

        // 3a. 关闭 QQ / 打开 QQ 主位
        LinearLayout rSplit = Ui.row(activity);
        TextView stopQqBtn = Ui.button(activity, t, "关闭 QQ", false);
        stopQqBtn.setOnClickListener(v -> PromptSheet.showConfirm(
                activity, "关闭 QQ？",
                "只停掉 QQ（机器人）进程：容器与 Agent 继续运行，登录态原地保留。"
                        + "关闭后不会被任何自动逻辑拉起，要恢复请点「打开 QQ」。",
                "关闭 QQ", () -> host().stopQqOnly(), "取消"));
        TextView startQqBtn = Ui.button(activity, t, "打开 QQ", true);
        startQqBtn.setOnClickListener(v -> confirmProxyBeforeAction(() -> host().startQqOnly()));
        rSplit.addView(stopQqBtn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f));
        LinearLayout.LayoutParams rslp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        rslp.leftMargin = dp(Theme.S2);
        rSplit.addView(startQqBtn, rslp);
        rstCard.addView(rSplit, topMargin(dp(Theme.S2)));
        rstCard.addView(Ui.text(activity,
                "被踢下线后拉不到二维码时，「关闭 QQ」再「打开 QQ」即可重新出码。打开时登录态在就快登，不在就等你手动拉码，绝不自动刷码。",
                Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

        LinearLayout r12 = Ui.row(activity);
        TextView lvl1Btn = Ui.button(activity, t, "L1 · QQ 进程内热重连", false);
        lvl1Btn.setOnClickListener(v -> confirmProxyBeforeAction(() -> {
            RemoteBridge.hotReconnectQq(activity);
            host().toast("已下发 QQ 进程内热重连（不断容器与 B 站）");
        }));
        TextView lvl2Btn = Ui.button(activity, t, "L2 · 仅重启 QQ", false);
        lvl2Btn.setOnClickListener(v -> confirmProxyBeforeAction(() -> host().restartQqOnly()));
        r12.addView(lvl1Btn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f));
        LinearLayout.LayoutParams r2lp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        r2lp.leftMargin = dp(Theme.S2);
        r12.addView(lvl2Btn, r2lp);
        rstCard.addView(r12, topMargin(dp(Theme.S2)));

        LinearLayout r34 = Ui.row(activity);
        TextView lvl3Btn = Ui.button(activity, t, "L3 · 重载 Agent 本体", false);
        lvl3Btn.setOnClickListener(v -> {
            RemoteBridge.restartAgentOnly(activity);
            host().toast("已触发 Agent 重载，QQ 与 B 站连接不受影响");
        });
        TextView lvl4Btn = Ui.button(activity, t, "L4 · 整容器全链路重启", false);
        lvl4Btn.setOnClickListener(v -> PromptSheet.showConfirm(
                activity, "确认整容器全链路重启？",
                "将依次重启整个 proot 容器、QQ 与各平台服务（短暂中断约数秒）。",
                "确认重启", () -> host().restartFullContainer(), "取消"));
        r34.addView(lvl3Btn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f));
        LinearLayout.LayoutParams r4lp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        r4lp.leftMargin = dp(Theme.S2);
        r34.addView(lvl4Btn, r4lp);
        rstCard.addView(r34, topMargin(dp(Theme.S2)));

        // 4. 网络出口与代理劫持排查卡
        LinearLayout netCard = Ui.addCard(col, activity, t, Theme.S3);
        LinearLayout netHead = Ui.row(activity);
        netHead.addView(Ui.strong(activity, "网络出口与代理防劫持", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        netPill = Ui.pill(activity, t, "检测中…", Ui.TONE_NEUTRAL);
        netHead.addView(netPill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        netCard.addView(netHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        netDetail = Ui.text(activity, "正在检测 Wi-Fi / 移动网络 / Tailscale 与代理 TUN 状态…", Theme.T_CAP, t.textSecondary);
        netCard.addView(netDetail, topMargin(dp(Theme.S2)));

        LinearLayout netBtns = Ui.row(activity);
        TextView copyRuleBtn = Ui.button(activity, t, "复制 sing-box/Clash 绕行规则", false);
        copyRuleBtn.setOnClickListener(v -> copyBypassRule());
        netBtns.addView(copyRuleBtn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1.3f));
        TextView vpnSetBtn = Ui.button(activity, t, "VPN 设置", false);
        vpnSetBtn.setOnClickListener(v -> {
            try { activity.startActivity(new Intent(Settings.ACTION_VPN_SETTINGS)); }
            catch (Throwable ignored) { host().toast("请从系统设置打开 VPN 管理"); }
        });
        LinearLayout.LayoutParams vlp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 0.7f);
        vlp.leftMargin = dp(Theme.S2);
        netBtns.addView(vpnSetBtn, vlp);
        netCard.addView(netBtns, topMargin(dp(Theme.S2)));

        // 5. 系统保活自检仪卡
        LinearLayout keepCard = Ui.addCard(col, activity, t, Theme.S3);
        LinearLayout keepHead = Ui.row(activity);
        keepHead.addView(Ui.strong(activity, "系统保活自检仪", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        keepScoreText = Ui.pill(activity, t, "-- 分", Ui.TONE_NEUTRAL);
        keepHead.addView(keepScoreText, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        keepCard.addView(keepHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        keepListBox = Ui.column(activity);
        keepCard.addView(keepListBox, topMargin(dp(Theme.S2)));

        // 6. 故障、下线档案概览与双轨诊断包（Q6 拍板：精炼概览卡 + 进入独立全屏专页）
        LinearLayout tlCard = Ui.addCard(col, activity, t, Theme.S3);
        LinearLayout tlHead = Ui.row(activity);
        tlHead.addView(Ui.strong(activity, "故障与下线档案（测试观测）", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        timelinePill = Ui.pill(activity, t, "读取中…", Ui.TONE_NEUTRAL);
        tlHead.addView(timelinePill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        tlCard.addView(tlHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        tlCard.addView(Ui.text(activity,
                "双轨全栈记录 QQ / 静默发送 / 进程容器 / B站抖音 / AI 核心故障（高价值档案永不自动删除，证据缺失一律写「不知道」）。",
                Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

        TextView openArchiveBtn = Ui.button(activity, t, "打开完整故障与下线档案（含错误码观测台） →", true);
        openArchiveBtn.setOnClickListener(v -> shell.pushHealthArchive());
        tlCard.addView(openArchiveBtn, topMargin(dp(Theme.S2)));

        timelineBox = Ui.column(activity);
        tlCard.addView(timelineBox, topMargin(dp(Theme.S2)));
        thrNote = Ui.text(activity, "", Theme.T_CAP, t.textSecondary);
        tlCard.addView(thrNote, topMargin(dp(Theme.S2)));

        LinearLayout exportRow = Ui.row(activity);
        TextView exportBtn = Ui.button(activity, t, "导出 24h 诊断包", false);
        exportBtn.setOnClickListener(v -> triggerExportBundle(exportBtn, 1));
        TextView export3Btn = Ui.button(activity, t, "3 天", false);
        export3Btn.setOnClickListener(v -> triggerExportBundle(export3Btn, 3));
        TextView export7Btn = Ui.button(activity, t, "7 天", false);
        export7Btn.setOnClickListener(v -> triggerExportBundle(export7Btn, 7));
        exportRow.addView(exportBtn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1.5f));
        LinearLayout.LayoutParams e3lp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 0.85f);
        e3lp.leftMargin = dp(6);
        exportRow.addView(export3Btn, e3lp);
        LinearLayout.LayoutParams e7lp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 0.85f);
        e7lp.leftMargin = dp(6);
        exportRow.addView(export7Btn, e7lp);
        tlCard.addView(exportRow, topMargin(dp(Theme.S2)));

        lastSig = "";
        lastProfileSig = "";
        refresh();
    }

    @Override
    void refresh() {
        super.refresh();
        final boolean remote = RemoteBridge.isRemote();
        RemoteControlManager rm = RemoteBridge.mgr();
        RemoteControlManager.RemoteSnapshot snap = (remote && rm != null) ? rm.activeSnapshot() : null;

        // 0. 更新全局三档模式与精准调配卡（支持本机与远程同步）
        KeepAliveProfile prof = readCurrentProfile(remote, snap);
        int dailyUsed = (remote && snap != null)
                ? snap.dailyRestartsUsed
                : ContainerService.readDailyRestartCount(activity.getFilesDir());
        String pSig = prof.mode + "|" + prof.isCustomizedFromLimited()
                + "|" + prof.autoStartOnBoot + "|" + prof.watchdogEnabled + "|" + prof.watchdogFusePerDay
                + "|" + prof.networkRecoveryWake + "|" + prof.probeMode + "|" + prof.probeIntervalSec
                + "|" + prof.msfDownHoldSec + "|" + prof.inboundSilenceSec + "|" + prof.heartbeatFreezeSec
                + "|" + prof.silenceThresholdMin + "|" + prof.maxGentleAttempts + "|" + prof.notifyAroundClock
                + "|" + dailyUsed + "|" + tuningExpanded + "|" + remote;
        if (!pSig.equals(lastProfileSig)) {
            lastProfileSig = pSig;
            renderModeCard(prof, dailyUsed);
        }

        // 1. 更新网络与保活自检
        if (remote && snap != null) {
            int nLevel = snap.netRiskLevel;
            String nBadge = snap.netRiskBadge.isEmpty() ? "远端检测中" : snap.netRiskBadge;
            if (netPill != null) {
                netPill.setText(nBadge);
                applyPillTone(netPill, nLevel == NetworkRiskLogic.RISK_PROXY_HIJACK || nLevel == NetworkRiskLogic.RISK_OFFLINE);
            }
            if (netDetail != null) {
                netDetail.setText(snap.netRiskSummary.isEmpty() ? "正在从远端读取网络健康状态…" : snap.netRiskSummary);
            }
            if (keepScoreText != null) {
                keepScoreText.setText(snap.keepAliveScore + " 分 · " + (snap.keepAliveBadge.isEmpty() ? "远端" : snap.keepAliveBadge));
                applyPillTone(keepScoreText, snap.keepAliveScore < 70);
            }
            if (keepListBox != null && keepListBox.getChildCount() == 0) {
                keepListBox.addView(Ui.text(activity, "当前处于远程控制模式；系统电池与权限项请在被控机本地点击自检修复。", Theme.T_CAP, t.textSecondary));
            }
        } else {
            NetworkRiskLogic.Report net = NetworkRiskDetector.inspect(activity);
            if (netPill != null) {
                netPill.setText(net.badge);
                applyPillTone(netPill, net.isWarn());
            }
            if (netDetail != null) {
                netDetail.setText(net.summary + "\n" + net.detail);
            }
            KeepAliveInspector.Summary ks = KeepAliveInspector.inspect(activity);
            if (keepScoreText != null) {
                keepScoreText.setText(ks.score + " 分 · " + ks.badge);
                applyPillTone(keepScoreText, ks.score < 70);
            }
            renderKeepAliveItems(ks);
        }

        // 2. 更新三平台状态列表与静默时间线
        StringBuilder sig = new StringBuilder();
        QqAuthState qq = host().qqAuthState();
        boolean contRun = host().containerRunning();
        sig.append(contRun).append('|').append(qq.phase).append('|').append(qq.uin).append('|').append(qq.offlineReason)
                .append("|stale:").append(qq.snapshotStale).append(':').append(qq.snapshotAgeMs / 30000L)
                .append("|sil:").append(prof.silenceThresholdMin);
        for (BotRegistry.Bot b : BotRegistry.list()) {
            for (BotRegistry.Binding row : b.bindings) {
                if (row.hostedBili()) {
                    JSONObject bs = RemoteBridge.biliStatus(b.id, row.id);
                    sig.append('|').append(b.id).append(':').append(row.id).append(':').append(bs.optString("state"));
                }
            }
            DouyinSettings.SessionSummary dy = RemoteBridge.douyinSummary(activity, b.id);
            sig.append("|dy:").append(b.id).append(':').append(dy.saved).append(':').append(dy.state).append(':').append(dy.lastCheckAt);
        }
        ContainerService.HealthMirror health = readHealthMirrorQuiet();
        sig.append("|h:").append(health.auth.silenceVerdict)
                .append(':').append(health.auth.onlineMs)
                .append(':').append(health.auth.inboundMessages)
                .append(':').append(health.auth.outboundOk)
                .append(':').append(health.auth.outboundFail)
                .append(':').append(health.auth.heartbeatAgeMs)
                .append(':').append(health.auth.writerState)
                .append(':').append(health.note)
                .append(':').append(timelineOpenKey)
                .append(':').append(health.events.size())
                .append(':').append(health.events.isEmpty() ? 0L : health.events.get(0).tsWall);
        String s = sig.toString();
        if (!s.equals(lastSig)) {
            lastSig = s;
            renderPlatforms(contRun, qq);
            renderPlatformMonitorGrid(contRun, qq);
            renderTimeline(health);
            if (thrNote != null) {
                long ms = remote
                        ? prof.silenceThresholdMs()
                        : com.whaleonebot.ContainerService.readHealthConfigSilenceMs(activity.getFilesDir(), prof.silenceThresholdMs());
                thrNote.setText("当前静默观测窗口：" + (ms / 60_000L)
                        + " 分钟 · 每次调整均自动写 CONFIG_CHANGED 留痕，可在顶部「详细精准调配」中修改。");
            }
        }
    }

    private KeepAliveProfile readCurrentProfile(boolean remote, RemoteControlManager.RemoteSnapshot snap) {
        if (remote && snap != null && snap.keepAliveConfigJson != null && !snap.keepAliveConfigJson.isEmpty()) {
            return KeepAliveProfile.fromJson(snap.keepAliveConfigJson);
        }
        try {
            return ContainerService.readKeepAliveProfile(activity.getFilesDir());
        } catch (Throwable ignored) {
            return KeepAliveProfile.limitedDefaults();
        }
    }

    private void saveProfile(final KeepAliveProfile next, final String summary, final String okToast) {
        if (RemoteBridge.isRemote()) {
            final RemoteControlManager rm = RemoteBridge.mgr();
            if (rm == null) { host().toast("当前未连接远端设备"); return; }
            new Thread(() -> {
                try {
                    JSONObject req = new JSONObject()
                            .put("configJson", next.toMergedJson(""))
                            .put("summary", summary == null ? "" : summary);
                    rm.callActiveRpc("health.setConfig", req, 10000);
                    rm.triggerSnapshotRefresh();
                    activity.runOnUiThread(() -> {
                        lastProfileSig = "";
                        host().toast(okToast);
                        refresh();
                    });
                } catch (Throwable err) {
                    activity.runOnUiThread(() -> host().toast("远端保存保活配置失败：" + err.getMessage()));
                }
            }, "remote-health-cfg").start();
            return;
        }
        boolean ok = ContainerService.saveKeepAliveProfile(activity, activity.getFilesDir(), next, summary);
        lastProfileSig = "";
        host().toast(ok ? okToast : "写入失败：存储不可写，本次未改动");
        refresh();
    }

    private void applyGlobalMode(String targetMode) {
        if (KeepAliveProfile.MODE_FULL.equals(targetMode)) {
            host().toast("「全面」模式暂未开放");
            return;
        }
        RemoteControlManager rm = RemoteBridge.mgr();
        KeepAliveProfile cur = readCurrentProfile(RemoteBridge.isRemote(), rm != null ? rm.activeSnapshot() : null);
        if (targetMode.equals(cur.mode)) return;
        KeepAliveProfile next = cur.withMode(targetMode);
        String msg = KeepAliveProfile.MODE_OFF.equals(targetMode)
                ? "已切换为「关闭」模式：所有自动化保活与重拉已停用，全面交由人工（观测记录照常）"
                : "已切换为「有限」模式：支持复用快登态拉起 QQ，仅在严格硬假死时动用克制三阶恢复";
        saveProfile(next, "全局模式切换：" + cur.modeDisplayTitle() + " -> " + next.modeDisplayTitle(), msg);
    }

    private void resetToLimitedDefaults() {
        KeepAliveProfile next = KeepAliveProfile.limitedDefaults();
        saveProfile(next, "一键恢复「有限」模式默认参数", "已恢复「有限」模式全部默认参数（已留痕）");
    }

    /** 写静默观测结算阈值 + 留痕（同时兼容 C8d 验收入口）。 */
    private void applySilenceThreshold(int minutes) {
        RemoteControlManager rm = RemoteBridge.mgr();
        KeepAliveProfile cur = readCurrentProfile(RemoteBridge.isRemote(), rm != null ? rm.activeSnapshot() : null);
        KeepAliveProfile next = cur.withSilenceThresholdMin(minutes);
        saveProfile(next,
                "静默观测窗口 " + cur.silenceThresholdMin + " 分钟 -> " + minutes + " 分钟（变更已留痕）",
                "静默观测窗口已设为 " + minutes + " 分钟（已留痕，60s 内生效）");
    }

    private void syncTuningVisibility() {
        if (tuningBox != null) tuningBox.setVisibility(tuningExpanded ? View.VISIBLE : View.GONE);
        if (tuningToggleBtn != null) tuningToggleBtn.setText(tuningExpanded ? "收起详细精准调配 ▴" : "详细精准调配 ▾");
    }

    private void renderModeCard(final KeepAliveProfile prof, int dailyUsed) {
        if (modePill != null) {
            modePill.setText(prof.modeDisplayTitle());
            applyPillTone(modePill, prof.isOff());
        }
        styleModeButton(modeOffBtn, prof.isOff(), false);
        styleModeButton(modeLimitedBtn, prof.isLimited(), false);
        styleModeButton(modeFullBtn, false, true);

        if (modeDescText != null) {
            if (prof.isOff()) {
                modeDescText.setText("当前为【关闭模式】：已停用自动拉起 QQ、系统闹钟拉活、自动唤醒与一切自动重启，全面交由人工处理；静默时间线与本地观测照常留痕。");
            } else {
                modeDescText.setText("当前为【有限模式】：启动/更新后自动复用快速登录态（失败即停人工态、绝不刷码）；常态零主动发包探活（零风控）；仅确认严格硬假死（心跳停更≥"
                        + (prof.heartbeatFreezeSec / 60) + "m 或 断链+零入站≥" + (prof.msfDownHoldSec / 60)
                        + "m）才先温和唤醒，仍冻结才最多 1 次/24h 复用快登重拉，失败立即转人工告警。");
            }
        }
        if (modeQuotaText != null) {
            modeQuotaText.setText("今日 24h 自动快登重拉配额：" + dailyUsed + " / " + prof.reloginMaxPerDay
                    + " 次 · 闹钟熔断上限：" + prof.watchdogFusePerDay + " 次/日 · 本地 3s 文件心跳零风控");
        }
        if (resetLimitedBtn != null) {
            boolean showReset = prof.isLimited() && prof.isCustomizedFromLimited();
            Ui.enabled(resetLimitedBtn, showReset);
            resetLimitedBtn.setAlpha(showReset ? 1f : 0.45f);
        }
        syncTuningVisibility();
        if (tuningExpanded && tuningBox != null) {
            renderTuningPanel(prof);
        }
    }

    private void styleModeButton(TextView btn, boolean selected, boolean locked) {
        if (btn == null) return;
        if (locked) {
            btn.setBackground(Drawables.round(t.ghostFill, t.cardStroke, dp(1), dp(Theme.R_BTN)));
            btn.setTextColor(t.textSecondary);
            btn.setAlpha(0.45f);
            return;
        }
        btn.setAlpha(1f);
        if (selected) {
            btn.setBackground(Drawables.round(t.accent, t.accent, dp(1), dp(Theme.R_BTN)));
            btn.setTextColor(t.onAccent);
        } else {
            btn.setBackground(Drawables.round(t.ghostFill, t.ghostStroke, dp(1), dp(Theme.R_BTN)));
            btn.setTextColor(t.ghostText);
        }
    }

    private void renderTuningPanel(final KeepAliveProfile prof) {
        tuningBox.removeAllViews();
        final boolean autoEditable = !prof.isOff();
        tuningBox.addView(Ui.divider(activity, t), topMargin(dp(4)));
        if (!autoEditable) {
            tuningBox.addView(Ui.text(activity,
                    "当前处于「关闭」模式：所有自动化保活项均已停用并锁定；仅「静默观测窗口」支持单独调整。切回「有限」模式即可精细调配。",
                    Theme.T_CAP, t.textSecondary), topMargin(dp(Theme.S2)));
        }

        // 分组 1：启动与系统拉活
        addTuningSectionHeader("一、启动与系统拉活");
        addBoolTuningRow(
                "启动/更新后复用快登",
                "App 启动或装包更新后自动拉起 QQ 复用快速登录态；快登失败立刻停人工态，绝不自动刷码。",
                prof.autoStartOnBoot, autoEditable,
                v -> saveProfile(prof.withAutoStartOnBoot(v),
                        "启动/更新后复用快登 -> " + (v ? "开启" : "关闭"),
                        "启动/更新后复用快登已" + (v ? "开启" : "关闭")));
        addBoolTuningRow(
                "系统闹钟保活拉起",
                "被 MIUI/HyperOS 杀后台后由系统闹钟拉起 App、容器与 Agent，快登有效且非人工关闭时顺带拉 QQ。",
                prof.watchdogEnabled, autoEditable,
                v -> saveProfile(prof.withWatchdogEnabled(v),
                        "系统闹钟保活拉起 -> " + (v ? "开启" : "关闭"),
                        "系统闹钟保活拉起已" + (v ? "开启" : "关闭")));
        addChoiceTuningRow(
                "每日闹钟拉活熔断上限",
                "单日被系统杀后台拉活超过此次数即熔断停手并告警，防高频重登泵。",
                new String[]{"3 次", "5 次(默认)", "10 次"},
                new int[]{3, 5, 10}, prof.watchdogFusePerDay, autoEditable,
                v -> saveProfile(prof.withWatchdogFusePerDay(v),
                        "每日闹钟熔断上限 -> " + v + " 次",
                        "每日闹钟熔断上限已设为 " + v + " 次"));
        addBoolTuningRow(
                "网络切换自动轻同步",
                "Wi-Fi/流量切换时自动发不掐网的轻同步；有限模式默认关闭。",
                prof.networkRecoveryWake, autoEditable,
                v -> saveProfile(prof.withNetworkRecoveryWake(v),
                        "网络切换自动轻同步 -> " + (v ? "开启" : "关闭"),
                        "网络切换自动轻同步已" + (v ? "开启" : "关闭")));

        // 分组 2：严格硬假死与观测门槛
        addTuningSectionHeader("二、严格硬假死与观测门槛");
        addChoiceTuningRow(
                "本地心跳硬冻结门槛（零风控）",
                "进程存活但本机 bot.json 停更超过此时长判定为硬假死（纯本地文件检查，零网络发包）。",
                new String[]{"2 分钟", "3 分钟(默认)", "5 分钟"},
                new int[]{120, 180, 300}, prof.heartbeatFreezeSec, autoEditable,
                v -> saveProfile(prof.withHeartbeatFreezeSec(v),
                        "本地心跳硬冻结门槛 -> " + (v / 60) + " 分钟",
                        "本地心跳硬冻结门槛已设为 " + (v / 60) + " 分钟"));
        addChoiceTuningRow(
                "MSF 断链持续门槛",
                "内核明确报长连接断开需持续超过此时长，才计入硬假死证据 ①。",
                new String[]{"2 分钟", "3 分钟(默认)", "5 分钟"},
                new int[]{120, 180, 300}, prof.msfDownHoldSec, autoEditable,
                v -> saveProfile(prof.withMsfDownHoldSec(v),
                        "MSF 断链持续门槛 -> " + (v / 60) + " 分钟",
                        "MSF 断链持续门槛已设为 " + (v / 60) + " 分钟"));
        addChoiceTuningRow(
                "入站静默证据门槛",
                "判硬假死时要求同时至少这么久没有任何入站消息（证据 ②）。",
                new String[]{"2 分钟", "3 分钟(默认)", "5 分钟"},
                new int[]{120, 180, 300}, prof.inboundSilenceSec, autoEditable,
                v -> saveProfile(prof.withInboundSilenceSec(v),
                        "入站静默证据门槛 -> " + (v / 60) + " 分钟",
                        "入站静默证据门槛已设为 " + (v / 60) + " 分钟"));
        addChoiceTuningRow(
                "静默观测结算窗口（只记录不杀进程）",
                "累计在线达此时长结算一次静默象限，变更自动留痕。",
                new String[]{"30 分钟", "60 分钟(默认)", "120 分钟"},
                new int[]{30, 60, 120}, prof.silenceThresholdMin, true,
                this::applySilenceThreshold);

        // 分组 3：恢复配额与提醒
        addTuningSectionHeader("三、恢复配额与提醒");
        addChoiceTuningRow(
                "确认硬假死后温和唤醒次数",
                "仅切前台 + 轻同步，绝不掐断网络；用完无效才进入 24h 快登重拉判断。",
                new String[]{"1 次(默认)", "2 次", "3 次"},
                new int[]{1, 2, 3}, prof.maxGentleAttempts, autoEditable,
                v -> saveProfile(prof.withMaxGentleAttempts(v),
                        "硬假死温和唤醒次数 -> " + v + " 次",
                        "硬假死温和唤醒次数已设为 " + v + " 次"));
        addBoolTuningRow(
                "主动发包探活（不推荐）",
                "默认关闭（被动·零发包零风控）；开启后每 5 分钟向腾讯发一次轻量探活包。",
                "interval".equals(prof.probeMode), autoEditable,
                v -> saveProfile(prof.withProbeMode(v ? "interval" : "passive"),
                        "主动发包探活 -> " + (v ? "定时(5m)" : "被动(零发包)"),
                        v ? "已开启低频定时探活（不推荐常开）" : "已恢复被动零发包模式（零风控）"));
        addBoolTuningRow(
                "全天高优先级离线提醒",
                "在快登失效、被踢或 24h 恢复配额用尽转人工时，全天推送高优系统通知。",
                prof.notifyAroundClock, autoEditable,
                v -> saveProfile(prof.withNotifyAroundClock(v),
                        "全天高优先级离线提醒 -> " + (v ? "开启" : "关闭"),
                        "全天高优先级离线提醒已" + (v ? "开启" : "关闭")));

        tuningBox.addView(Ui.text(activity,
                "安全硬红线（不可调松）：24 小时内自动快登重拉硬上限 = 1 次；绝不自动刷二维码；绝不对在线会话强掐网。",
                Theme.T_CAP, t.textSecondary), topMargin(dp(Theme.S2)));
    }

    private void addTuningSectionHeader(String title) {
        tuningBox.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary), topMargin(dp(Theme.S3)));
    }

    private interface BoolConsumer { void accept(boolean v); }
    private interface IntConsumer { void accept(int v); }

    private void addBoolTuningRow(String title, String hint, final boolean current, boolean enabled, final BoolConsumer onToggle) {
        LinearLayout row = Ui.row(activity);
        row.setPadding(0, dp(6), 0, dp(6));
        LinearLayout left = Ui.column(activity);
        left.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        left.addView(Ui.text(activity, hint, Theme.T_CAP, t.textSecondary), topMargin(dp(2)));
        row.addView(left, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

        TextView toggle = Ui.button(activity, t, current ? "已开启" : "已关闭", current && enabled);
        Ui.enabled(toggle, enabled);
        toggle.setAlpha(enabled ? 1f : 0.45f);
        toggle.setOnClickListener(v -> onToggle.accept(!current));
        LinearLayout.LayoutParams lp = Ui.llp(WRAP_CONTENT, dp(Theme.TOUCH));
        lp.leftMargin = dp(Theme.S2);
        row.addView(toggle, lp);
        tuningBox.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
    }

    private void addChoiceTuningRow(String title, String hint, String[] labels, final int[] values, int currentVal, boolean enabled, final IntConsumer onPick) {
        tuningBox.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary), topMargin(dp(Theme.S2)));
        tuningBox.addView(Ui.text(activity, hint, Theme.T_CAP, t.textSecondary), topMargin(dp(2)));
        LinearLayout row = Ui.row(activity);
        for (int i = 0; i < labels.length; i++) {
            final int val = values[i];
            boolean sel = (val == currentVal);
            TextView btn = Ui.button(activity, t, labels[i], sel && enabled);
            Ui.enabled(btn, enabled);
            btn.setAlpha(enabled ? 1f : 0.45f);
            btn.setOnClickListener(v -> { if (val != currentVal) onPick.accept(val); });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
            if (i > 0) lp.leftMargin = dp(Theme.S2);
            row.addView(btn, lp);
        }
        tuningBox.addView(row, topMargin(dp(4)));
    }

    private void triggerExportBundle(final TextView btn, final int days) {
        final CharSequence orig = btn.getText();
        btn.setEnabled(false);
        btn.setText("导出中…");
        final java.io.File files = activity.getFilesDir();
        final boolean remote = RemoteBridge.isRemote();
        new Thread(() -> {
            java.io.File out = null;
            try {
                if (remote) {
                    RemoteControlManager rm = RemoteBridge.mgr();
                    if (rm != null) {
                        JSONObject res = rm.callActiveRpc("health.exportBundle",
                                new JSONObject().put("rangeDays", days), 20000);
                        if (res != null && res.optBoolean("ok", false)) {
                            java.io.File dir = com.whaleonebot.HealthBundle.exportDir(activity, files);
                            if (dir.isDirectory() || dir.mkdirs()) {
                                String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date());
                                out = new java.io.File(dir, "remote-health-bundle-" + days + "d-" + stamp + ".txt");
                                try (java.io.FileOutputStream fos = new java.io.FileOutputStream(out, false)) {
                                    fos.write(res.optString("bundleText", "").getBytes(java.nio.charset.StandardCharsets.UTF_8));
                                }
                            }
                        }
                    }
                } else {
                    out = com.whaleonebot.HealthBundle.export(activity, files, days);
                }
            } catch (Throwable ignored) {}
            final java.io.File finalOut = out;
            activity.runOnUiThread(() -> {
                btn.setEnabled(true);
                btn.setText(orig);
                if (finalOut == null) {
                    host().toast("导出失败：诊断目录不可写或远端无响应（不影响机器人运行）");
                } else {
                    host().toast(com.whaleonebot.HealthBundle.describe(finalOut)
                            + " · 路径 " + finalOut.getAbsolutePath());
                }
            });
        }, "whale-export-bundle").start();
    }

    private LinearLayout platformMonitorBox;
    private HealthArchiveEngine.Report cachedArchive;
    private Map<String, Object> cachedGroupedChat;
    private long cachedArchiveAt = 0L;
    private boolean archiveFetching = false;

    private void refreshArchiveSummaryAsync() {
        final long now = System.currentTimeMillis();
        if (archiveFetching || (cachedArchive != null && now - cachedArchiveAt < 5000L)) return;
        archiveFetching = true;
        final boolean remote = RemoteBridge.isRemote();
        final java.io.File files = activity.getFilesDir();
        new Thread(() -> {
            HealthArchiveEngine.Report rep = null;
            Map<String, Object> grp = null;
            try {
                if (remote) {
                    RemoteControlManager rm = RemoteBridge.mgr();
                    if (rm != null) {
                        JSONObject res = rm.callActiveRpc("health.archive",
                                new JSONObject().put("rangeDays", 7), 10000);
                        if (res != null && res.optBoolean("ok", false)) {
                            rep = HealthArchiveEngine.fromCompactJson(res.optString("archiveJson", ""));
                        }
                    }
                } else {
                    rep = HealthArchiveEngine.loadFromDir(
                            com.whaleonebot.HealthEventWriter.healthDir(files), 7, System.currentTimeMillis());
                }
                Object gObj = DashApi.json(activity, "api/incidents/grouped?days=14&limit=15&state=open", 8000);
                grp = BotConfigJson.asObject(gObj);
            } catch (Throwable ignored) {}
            final HealthArchiveEngine.Report fRep = rep;
            final Map<String, Object> fGrp = grp;
            activity.runOnUiThread(() -> {
                archiveFetching = false;
                if (fRep != null || fGrp != null) {
                    if (fRep != null) cachedArchive = fRep;
                    if (fGrp != null) cachedGroupedChat = fGrp;
                    cachedArchiveAt = System.currentTimeMillis();
                    lastSig = "";
                    refresh();
                }
            });
        }, "whale-lh-archive-preview").start();
    }

    private ContainerService.HealthMirror readHealthMirrorQuiet() {
        try {
            return ContainerService.readHealthMirror(activity.getFilesDir());
        } catch (Throwable t) {
            return ContainerService.HealthMirror.empty("读取健康镜像异常：" + t);
        }
    }

    /**
     * D290 静默时间线：按指纹分组展示最近事件（code / 时间 / 阈值 / 实际值 / evidence 标记）。
     *
     * <p>铁律：`evidence=unknown` **只能显示成「不知道」**，不得渲染成原因；
     * 读不到就写「没有数据」，不得拿「一切正常」冒充。
     */
    private void renderTimeline(ContainerService.HealthMirror health) {
        if (timelineBox == null) return;
        timelineBox.removeAllViews();
        QqAuthState auth = health.auth;
        if (timelinePill != null) {
            String badge;
            String silAlert = auth.silenceAlertBadge();
            if (!auth.hasHealthData() && health.events.isEmpty()) {
                badge = "无健康数据";
            } else if (!silAlert.isEmpty()) {
                badge = silAlert;
            } else if (auth.silenceVerdict.isEmpty()) {
                badge = "待结算";
            } else {
                badge = silenceLabel(auth.silenceVerdict);
            }
            timelinePill.setText(badge);
            applyPillTone(timelinePill, !silAlert.isEmpty() || auth.isAnomalyDegraded()
                    || "SILENT_NO_REPLY".equals(auth.silenceVerdict)
                    || "INBOUND_STALL_SUSPECT".equals(auth.silenceVerdict)
                    || !health.note.isEmpty());
        }

        StringBuilder sum = new StringBuilder();
        sum.append("入站 ").append(auth.inboundMessages)
                .append(" · 出站成功 ").append(auth.outboundOk)
                .append(" · 失败 ").append(auth.outboundFail)
                .append(" · 在线 ").append(auth.onlineMs > 0 ? ms(auth.onlineMs) : "未知")
                .append(" · 心跳 ").append(auth.heartbeatAgeMs > 0 ? (ms(auth.heartbeatAgeMs) + "前") : "未知")
                .append(" · writer ").append(auth.writerState.isEmpty() ? "未知" : auth.writerState);
        timelineBox.addView(Ui.text(activity, sum.toString(), Theme.T_CAP, t.textSecondary));
        timelineBox.addView(Ui.text(activity,
                        "最近一次成功出站：" + (auth.lastOutboundOkAt > 0 ? formatTime(auth.lastOutboundOkAt) : "未知（从未记录）")
                                + " · 事件文件：" + (health.eventsFile.isEmpty() ? "无" : health.eventsFile),
                        Theme.T_CAP, t.textSecondary),
                topMargin(dp(2)));
        if (!health.note.isEmpty()) {
            timelineBox.addView(Ui.text(activity, "读取说明：" + health.note, Theme.T_CAP, t.textSecondary), topMargin(dp(2)));
        }

        // ★ v1.2.26：双轨聚合概览 + 最近 3 起双语事故预览（彻底不受 200 条旧缓冲冲刷影响，本机/远程一致）
        refreshArchiveSummaryAsync();
        if (cachedArchive != null) {
            HealthArchiveEngine.Summary as = cachedArchive.summary;
            timelineBox.addView(Ui.divider(activity, t));
            timelineBox.addView(Ui.strong(activity,
                            "近 7 天档案概览：今日下线 " + as.todayOffline + " · 报错 " + as.todayErrors
                                    + " · 测试观测 " + as.todayObserved + " · 累计事故 " + as.totalIncidents + " 起",
                            Theme.T_CAP, t.textPrimary),
                    topMargin(dp(Theme.S1)));
            timelineBox.addView(Ui.text(activity,
                            "单次在线中位 " + HealthArchiveEngine.fmtDuration(as.medianOnlineMs)
                                    + " · 最长 " + HealthArchiveEngine.fmtDuration(as.maxOnlineMs)
                                    + " · 疑似静默 " + as.totalSuspectedOffline + " · 已标注 " + as.totalAnnotated,
                            Theme.T_CAP, t.textSecondary),
                    topMargin(dp(2)));
            if (cachedGroupedChat != null) {
                Map<String, Object> cSum = BotConfigJson.asObject(cachedGroupedChat.get("summary"));
                if (cSum != null) {
                    long openG = (long) DashApi.num(cSum, "openGroups");
                    long openH = (long) DashApi.num(cSum, "openHits");
                    long critH = (long) DashApi.num(cSum, "criticalHits");
                    timelineBox.addView(Ui.text(activity,
                                    "聊天与 AI 运行错误（incident-pilot）：" + openG + " 组归一化待处理（累计 "
                                            + openH + " 次" + (critH > 0 ? " · 严重待对账 " + critH : "") + "）",
                                    Theme.T_CAP, critH > 0 ? (t.dark ? 0xFFFF8A80 : 0xFFC62828) : t.textSecondary),
                            topMargin(dp(2)));
                }
            }
            if (cachedArchive.incidents.isEmpty()) {
                timelineBox.addView(Ui.text(activity, "近 7 天暂无聚合事故记录。", Theme.T_CAP, t.textTertiary),
                        topMargin(dp(Theme.S1)));
            } else {
                int showN = Math.min(cachedArchive.incidents.size(), 3);
                for (int i = 0; i < showN; i++) {
                    HealthArchiveEngine.Incident inc = cachedArchive.incidents.get(i);
                    timelineBox.addView(Ui.divider(activity, t));
                    LinearLayout row = Ui.column(activity);
                    row.setPadding(0, dp(4), 0, dp(4));
                    row.setClickable(true);
                    row.setOnClickListener(v -> shell.pushHealthArchive());
                    row.addView(Ui.strong(activity,
                            "[" + HealthArchiveEngine.severityLabelZh(inc.severity) + " · "
                                    + HealthArchiveEngine.domainLabel(inc.domain) + "] " + inc.titleZh,
                            Theme.T_CAP, t.textPrimary));
                    String sub = inc.rawCodeKey + " ×" + inc.count
                            + " · " + HealthArchiveEngine.fmtTime(inc.lastAt)
                            + " · 证据：" + evidenceBadge(inc.evidence)
                            + (inc.annotation != null ? (" · 已标[" + HealthArchiveEngine.annotationLabelZh(inc.annotation.label) + "]") : "");
                    row.addView(Ui.text(activity, sub, Theme.T_CAP, t.textSecondary), topMargin(dp(2)));
                    timelineBox.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
                }
            }
            return;
        }

        if (health.events.isEmpty()) {
            timelineBox.addView(Ui.text(activity,
                            "还没有当日事件记录（writer 未启动或确实没有事件）。这不等于「正常」，只是没有观测数据。",
                            Theme.T_CAP, t.textSecondary),
                    topMargin(dp(Theme.S2)));
            return;
        }

        // 按指纹分组：同码同类问题并到一组，组间按最新事件先后排列。
        // ★ 分级（用户口径：人只需知道必须知道的，其余交给 AI 查）：
        //   默认只列「人必须知道」的事件；内部观测（心跳/入站出站/探活/自检采样/启动）折叠成一行计数。
        Map<String, List<ContainerService.HealthEvent>> groups = new LinkedHashMap<>();
        int internalCount = 0;
        for (ContainerService.HealthEvent ev : health.events) {
            if (!humanRelevant(ev.code)) { internalCount += 1; continue; }
            String key = ev.fp.isEmpty() ? ("code:" + ev.code) : ev.fp;
            List<ContainerService.HealthEvent> bucket = groups.get(key);
            if (bucket == null) {
                bucket = new ArrayList<>();
                groups.put(key, bucket);
            }
            bucket.add(ev);
        }
        if (groups.isEmpty() && internalCount > 0) {
            timelineBox.addView(Ui.text(activity,
                            "当前没有需要你处理的事件。另有 " + internalCount
                                    + " 条内部观测记录（心跳/入站出站/探活/自检采样），AI 可通过「导出诊断包」直接查。",
                            Theme.T_CAP, t.textSecondary),
                    topMargin(dp(Theme.S2)));
            return;
        }

        int groupIdx = 0;
        for (Map.Entry<String, List<ContainerService.HealthEvent>> e : groups.entrySet()) {
            if (groupIdx >= TIMELINE_MAX_GROUPS) {
                timelineBox.addView(Ui.text(activity,
                                "还有 " + (groups.size() - groupIdx) + " 组更早的指纹未显示（只展示最近 " + TIMELINE_MAX_GROUPS + " 组）。",
                                Theme.T_CAP, t.textSecondary),
                        topMargin(dp(Theme.S2)));
                break;
            }
            groupIdx++;
            timelineBox.addView(Ui.divider(activity, t));
            List<ContainerService.HealthEvent> rows = e.getValue();
            ContainerService.HealthEvent newest = rows.get(0);

            LinearLayout head = Ui.row(activity);
            head.setPadding(0, dp(6), 0, dp(6));
            LinearLayout headCol = Ui.column(activity);
            headCol.addView(Ui.strong(activity, newest.code.isEmpty() ? "（无 code）" : newest.code,
                    Theme.T_BODY, t.textPrimary));
            headCol.addView(Ui.text(activity,
                            "指纹 " + (newest.fp.isEmpty() ? "无" : newest.fp)
                                    + " · 共 " + rows.size() + " 条 · 最近 " + formatTime(newest.tsWall),
                            Theme.T_CAP, t.textSecondary),
                    topMargin(dp(2)));
            head.addView(headCol, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            boolean evWarn = !"observed".equals(newest.evidence);
            TextView evPill = Ui.pill(activity, t, evidenceBadge(newest.evidence),
                    evWarn ? Ui.TONE_WARN : Ui.TONE_NEUTRAL);
            applyPillTone(evPill, evWarn);
            head.addView(evPill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
            timelineBox.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

            for (int i = 0; i < rows.size() && i < TIMELINE_MAX_ROWS; i++) {
                addTimelineEventRow(rows.get(i), health.events);
            }
            if (rows.size() > TIMELINE_MAX_ROWS) {
                timelineBox.addView(Ui.text(activity,
                                "该组还有 " + (rows.size() - TIMELINE_MAX_ROWS) + " 条更早的同类事件未展开。",
                                Theme.T_CAP, t.textSecondary),
                        topMargin(dp(2)));
            }
        }
        if (internalCount > 0) {
            timelineBox.addView(Ui.text(activity,
                            "另有 " + internalCount
                                    + " 条内部观测记录（心跳/入站出站/探活/自检采样）未列出——它们不是行动项，"
                                    + "需要时用下方「导出诊断包」交给 AI 查。",
                            Theme.T_CAP, t.textSecondary),
                    topMargin(dp(Theme.S2)));
        }
    }

    /** 单条事件行：code / 时间 / 阈值 / 实际值 / evidence；点击展开前后 5 分钟上下文。 */
    private void addTimelineEventRow(final ContainerService.HealthEvent ev,
                                     final List<ContainerService.HealthEvent> all) {
        final String key = eventKey(ev);
        final boolean open = key.equals(timelineOpenKey);
        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(6), dp(6), 0, dp(6));
        row.setClickable(true);
        row.setOnClickListener(v -> {
            timelineOpenKey = open ? "" : key;
            refresh();
        });

        LinearLayout col = Ui.column(activity);
        col.addView(Ui.text(activity,
                        formatTime(ev.tsWall) + " · " + (open ? "▾ " : "▸ ") + contextHint(ev),
                        Theme.T_CAP, t.textPrimary));
        String evidenceLine = "证据：" + evidenceText(ev);
        col.addView(Ui.text(activity, evidenceLine, Theme.T_CAP,
                        "unknown".equals(ev.evidence) ? (t.dark ? 0xFFFF8A80 : 0xFFC62828) : t.textSecondary),
                topMargin(dp(2)));
        row.addView(col, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        timelineBox.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        if (!open) return;
        // 前后 5 分钟上下文：从**全部**保留事件里筛，不只本组（跨组才有诊断价值）。
        long from = ev.tsWall - TIMELINE_CONTEXT_MS;
        long to = ev.tsWall + TIMELINE_CONTEXT_MS;
        LinearLayout ctx = Ui.column(activity);
        ctx.setPadding(dp(12), dp(4), 0, dp(8));
        int n = 0;
        for (int i = all.size() - 1; i >= 0; i--) {   // all 是最新在前，这里转成时间正序看
            ContainerService.HealthEvent o = all.get(i);
            if (o.tsWall < from || o.tsWall > to) continue;
            n++;
            ctx.addView(Ui.text(activity,
                            formatTime(o.tsWall) + "  " + (o.code.isEmpty() ? "（无 code）" : o.code)
                                    + " · " + evidenceBadge(o.evidence)
                                    + (eventKey(o).equals(key) ? "  ← 本行" : ""),
                            Theme.T_CAP, t.textSecondary),
                    topMargin(dp(2)));
        }
        if (n == 0) {
            ctx.addView(Ui.text(activity, "这条事件前后 5 分钟内没有其它记录。", Theme.T_CAP, t.textSecondary));
        }
        timelineBox.addView(ctx, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
    }

    /**
     * 「人必须知道」的事件白名单。其余（心跳/入站出站计数/探活成功/自检采样/启动打点/降级留痕）
     * 对人不构成行动项，留给 AI 通过诊断包查——界面堆满反而会让人漏掉真正要处理的那条。
     */
    private static boolean humanRelevant(String code) {
        if (code == null) return false;
        switch (code) {
            case "SILENT_NO_REPLY":          // 消息进来了，机器人 60 分钟没说话
            case "INBOUND_STALL_SUSPECT":    // 消息根本没进来（疑似）
            case "LOCAL_FREEZE":             // 本地假死
            case "LOCAL_FREEZE_CLEARED":     // 假死恢复
            case "KICKED_OFFLINE":           // 被踢下线
            case "TOKEN_EXPIRED":            // 票据过期
            case "MANUAL_LOGIN_REQUIRED":    // 需要人工扫码
            case "MSF_SSO_ERR":              // 底层会话错误码（-10003/-10004）
            case "WATCHDOG_QUICK_RESTART":   // 自动免扫码重建（人要知道它动过手）
            case "WATCHDOG_NOTIFY_OFFLINE":  // 看门狗放弃自动恢复
            case "CONFIG_CHANGED":           // 阈值被改过（影响历史可比性）
                return true;
            default:
                return false;
        }
    }

    private String contextHint(ContainerService.HealthEvent ev) {
        StringBuilder sb = new StringBuilder();
        sb.append(ev.ruleId.isEmpty() ? ev.kind : ev.ruleId);
        if (ev.threshold > 0) sb.append(" · 阈值 ").append(fmtValue(ev.ruleId, true, ev.threshold));
        if (ev.actual > 0) sb.append(" · 实际 ").append(fmtValue(ev.ruleId, false, ev.actual));
        if (!ev.decision.isEmpty()) sb.append(" · 决定 ").append(ev.decision);
        if (!ev.reasonClass.isEmpty()) sb.append(" · 归类 ").append(ev.reasonClass);
        return sb.toString();
    }

    /**
     * 按判据给数值配单位。★ 真机实测教训：统一按毫秒渲染会把「自检 100 分」显示成「100ms」，
     * 人一看就错；不同 rule 的 threshold/actual 语义根本不同（分数 / 次数 / 秒 / 分钟）。
     */
    private static String fmtValue(String ruleId, boolean isThreshold, long v) {
        if (v <= 0) return "";
        String id = ruleId == null ? "" : ruleId;
        if ("selfCheckScore".equals(id)) return v + " 分";
        if ("silenceSettlement".equals(id) || "silenceThresholdMs".equals(id)) return (v / 60_000L) + " 分钟";
        if ("heartbeatAge".equals(id)) {
            return v >= 60_000L ? (v / 60_000L) + " 分钟" : (v / 1000L) + " 秒";
        }
        if ("probe90s".equals(id)) return isThreshold ? (v / 1000L) + " 秒" : v + " 次";
        if ("consoleWatchdog".equals(id) || id.startsWith("watchdog")) return v + " 次";
        if ("onlineSegment".equals(id)) return (v / 60_000L) + " 分钟";
        return ms(v);
    }

    private static String eventKey(ContainerService.HealthEvent ev) {
        return ev.tsWall + "|" + ev.seq;
    }

    /** 证据三档短标签（unknown 一律写「不知道」）。 */
    private static String evidenceBadge(String evidence) {
        if ("observed".equals(evidence)) return "实测";
        if ("inferred".equals(evidence)) return "推断";
        if ("unknown".equals(evidence)) return "不知道";
        return "证据缺失";
    }

    /** 证据一句话；unknown 必须显示为「不知道」并附「不知道什么」，绝不当原因渲染。 */
    private static String evidenceText(ContainerService.HealthEvent ev) {
        if ("unknown".equals(ev.evidence)) {
            return "不知道" + (ev.unknown.isEmpty() ? "（事件未写明不知道什么）" : "：" + ev.unknown);
        }
        if ("inferred".equals(ev.evidence)) {
            return "推断" + (ev.evidenceRef.isEmpty() ? "（缺 evidenceRef，不可当事实）" : " · 出处 " + ev.evidenceRef);
        }
        if ("observed".equals(ev.evidence)) {
            return "实测" + (ev.detail.isEmpty() ? "" : " · " + ev.detail);
        }
        return "证据标记缺失（不可当事实）";
    }

    private static String silenceLabel(String verdict) {
        if ("SILENCE_NONE".equals(verdict)) return "有来有回";
        if ("SILENT_NO_REPLY".equals(verdict)) return "静默 · 有入站未回";
        if ("INBOUND_STALL_SUSPECT".equals(verdict)) return "疑似入站停滞";
        if ("QUIET_IDLE".equals(verdict)) return "安静空闲";
        return verdict;
    }

    /** 毫秒 → 人话时长（只用于展示，不做任何判定）。 */
    private static String ms(long v) {
        if (v <= 0) return "0";
        if (v < 1000) return v + "ms";
        long s = v / 1000;
        if (s < 60) return s + "s";
        long m = s / 60;
        if (m < 60) return m + "m" + (s % 60 == 0 ? "" : (s % 60) + "s");
        return (m / 60) + "h" + (m % 60 == 0 ? "" : (m % 60) + "m");
    }

    private void renderKeepAliveItems(KeepAliveInspector.Summary ks) {
        if (keepListBox == null) return;
        keepListBox.removeAllViews();
        for (int i = 0; i < ks.items.size(); i++) {
            final KeepAliveInspector.CheckItem item = ks.items.get(i);
            if (i > 0) keepListBox.addView(Ui.divider(activity, t));
            LinearLayout row = Ui.row(activity);
            row.setPadding(0, dp(6), 0, dp(6));
            LinearLayout txt = Ui.column(activity);
            txt.addView(Ui.strong(activity, (item.ok ? "✓ " : "⚠ ") + item.title, Theme.T_BODY,
                    item.ok ? t.textPrimary : (t.dark ? 0xFFFF8A80 : 0xFFC62828)));
            txt.addView(Ui.text(activity, item.detail, Theme.T_CAP, t.textSecondary), topMargin(dp(2)));
            row.addView(txt, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            if (item.action != KeepAliveInspector.ACTION_NONE) {
                TextView fixBtn = Ui.pill(activity, t, item.fixLabel, item.ok ? Ui.TONE_NEUTRAL : Ui.TONE_WARN);
                fixBtn.setClickable(true);
                fixBtn.setOnClickListener(v -> {
                    if (item.action == KeepAliveInspector.ACTION_BYPASS_PROXY) {
                        copyBypassRule();
                    } else {
                        KeepAliveInspector.executeFix(activity, item, this::refresh);
                    }
                });
                LinearLayout.LayoutParams flp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
                flp.leftMargin = dp(8);
                row.addView(fixBtn, flp);
            }
            keepListBox.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        }
    }

    private void renderPlatforms(boolean contRun, QqAuthState qq) {
        if (platBox == null) return;
        platBox.removeAllViews();

        // A. QQ 行
        BotRegistry.Bot primary = BotRegistry.primary();
        // ★ 2026-11-30：快照过期（进程死了但 bot.json 冻结在最后一刻）时，这一行**不许**显示"在线/正常"，
        //   只能显示"不知道"。否则就会出现用户看到的那种矛盾：设备明明已掉线，界面还说已登录。
        boolean qqStale = qq.snapshotStale;
        boolean qqWarn = qqStale || !contRun || qq.isOfflineAlert() || "degraded".equals(qq.phase)
                || qq.isMsfDisconnected() || qq.isSsoTicketInvalid() || qq.isAnomalyDegraded() || !qq.silenceAlertBadge().isEmpty();
        String qqBadge = qqStale ? "数据已过期 · 不知道" : qq.shortBadge(contRun);
        String qqDetail = qqStale
                ? (qq.snapshotNote() + "\n最后已知：phase=" + qq.phase + (qq.uin.isEmpty() ? "" : " · uin=" + qq.uin))
                : (qq.detailMessage(contRun) + (qq.lastHealthyAt > 0
                        ? ("\n上次探活：" + formatTime(qq.lastHealthyAt) + " · 快登票据：" + (qq.canQuickLogin ? "可用" : "无"))
                        : ""));
        addPlatformRow(
                "QQ 机器人",
                qqBadge,
                qqDetail,
                qqWarn,
                "打开 QQ 页",
                () -> {
                    if (primary != null) shell.pushBotStart(primary.id);
                    else shell.pushPlatformBots(BotRegistry.P_QQ);
                }
        );

        // B. B 站各槽位行
        int biliCount = 0;
        for (final BotRegistry.Bot b : BotRegistry.list()) {
            for (final BotRegistry.Binding row : b.bindings) {
                if (!row.hostedBili()) continue;
                biliCount++;
                platBox.addView(Ui.divider(activity, t));
                JSONObject bs = RemoteBridge.biliStatus(b.id, row.id);
                String st = bs.optString("state", "stopped");
                String ref = bs.optString("refreshSummary", "");
                boolean ok = BiliPlatformState.verified(st, row.accountId, bs.optString("selfId"));
                String label = BiliPlatformState.label(st, row.accountId, bs.optString("selfId"));
                addPlatformRow(
                        "bilibili · " + b.name + " (UID " + row.accountId + ")",
                        ok ? "在线已核验" : label,
                        (ref.isEmpty() ? "支持独立热重启与退避自愈" : ref),
                        !ok && !"stopped".equals(st),
                        ok ? "热重启" : "去处理",
                        () -> {
                            if (ok) {
                                RemoteBridge.restartBili(activity, b.id, row.id, row.peerId);
                                host().toast("正在独立热重启 B 站 UID " + row.accountId);
                            } else {
                                shell.pushBiliAccounts(b.id, "start");
                            }
                        }
                );
            }
        }
        if (biliCount == 0) {
            platBox.addView(Ui.divider(activity, t));
            addPlatformRow("bilibili", "暂未添加账号", "点击进入 B 站页面可扫码、官网登录或导入 Cookie", false,
                    "去配置", () -> shell.pushPlatformBots(BotRegistry.P_BILIBILI));
        }

        // C. 抖音各机器人行
        int dyCount = 0;
        for (final BotRegistry.Bot b : BotRegistry.list()) {
            DouyinSettings.SessionSummary dy = RemoteBridge.douyinSummary(activity, b.id);
            if (!dy.saved && dyCount > 0) continue;
            dyCount++;
            platBox.addView(Ui.divider(activity, t));
            String badge = !dy.saved ? "未登录"
                    : ("verified".equals(dy.state) || dy.verified ? "已验真在线"
                    : ("expired".equals(dy.state) ? "已失效需重登" : "已保存待核验"));
            String sub = !dy.saved ? "支持桌面扫码/短信自动捕获，每 45 分钟低频保活"
                    : ((!dy.nickname.isEmpty() ? dy.nickname + " · " : "") + "上次探活 " + formatTime(dy.lastCheckAt)
                    + (dy.lastError.isEmpty() ? "" : "\n" + dy.lastError));
            addPlatformRow(
                    "抖音 · " + b.name,
                    badge,
                    sub,
                    dy.saved && "expired".equals(dy.state),
                    dy.saved && !"expired".equals(dy.state) ? "核验" : "去登录",
                    () -> {
                        if (dy.saved && !"expired".equals(dy.state)) {
                            host().toast("正在核验抖音登录态…");
                            new Thread(() -> {
                                RemoteBridge.probeDouyin(activity, b.id);
                                activity.runOnUiThread(this::refresh);
                            }, "lh-dy-probe").start();
                        } else {
                            shell.pushDouyinPlatform(b.id, "start");
                        }
                    }
            );
        }
    }

    private void addPlatformRow(String title, String badge, String detail, boolean warn, String btnText, Runnable onClick) {
        LinearLayout row = Ui.row(activity);
        row.setPadding(0, dp(8), 0, dp(8));
        LinearLayout left = Ui.column(activity);
        LinearLayout head = Ui.row(activity);
        head.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView pill = Ui.pill(activity, t, badge, warn ? Ui.TONE_WARN : Ui.TONE_NEUTRAL);
        applyPillTone(pill, warn);
        head.addView(pill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        left.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        left.addView(Ui.text(activity, detail, Theme.T_CAP, t.textSecondary), topMargin(dp(4)));
        row.addView(left, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

        TextView act = Ui.button(activity, t, btnText, false);
        act.setOnClickListener(v -> onClick.run());
        LinearLayout.LayoutParams alp = Ui.llp(WRAP_CONTENT, dp(Theme.TOUCH));
        alp.leftMargin = dp(8);
        row.addView(act, alp);
        platBox.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
    }

    private void renderPlatformMonitorGrid(boolean contRun, QqAuthState qq) {
        if (platformMonitorBox == null) return;
        platformMonitorBox.removeAllViews();
        Map<String, Object> sum = cachedGroupedChat == null ? null : BotConfigJson.asObject(cachedGroupedChat.get("summary"));
        Map<String, Object> byPf = sum == null ? null : BotConfigJson.asObject(sum.get("byPlatform"));
        long qqChatErr = byPf == null ? 0L : (long) DashApi.num(byPf, "qq");
        long biliErr = byPf == null ? 0L : (long) DashApi.num(byPf, "bilibili");
        long dyErr = byPf == null ? 0L : (long) DashApi.num(byPf, "douyin");
        long aiErr = byPf == null ? 0L : (long) DashApi.num(byPf, "agent");

        addMonitorEntryRow("QQ 独立检测页",
                qq.snapshotStale ? "状态未知" : (qq.shortBadge(contRun) + (qqChatErr > 0 ? " · 聊天报错 " + qqChatErr : "")),
                "连接态 · 在线时长台账 · -10004 测试观测 · 静默四象限 · 聊天报错与待对账",
                qq.snapshotStale || qq.isOfflineAlert() || qq.isSsoTicketInvalid() || qq.isMsfDisconnected()
                        || qq.isAnomalyDegraded() || !qq.silenceAlertBadge().isEmpty()
                        || "degraded".equals(qq.phase) || qqChatErr > 0,
                () -> shell.pushPlatformMonitor(PlatformMonitorScreen.SCOPE_QQ));
        platformMonitorBox.addView(Ui.divider(activity, t));
        addMonitorEntryRow("B 站独立检测页",
                biliErr > 0 ? ("报错 " + biliErr + " 次") : "会话与工具正常",
                "托管账号核验态 · Cookie/风控跃迁 · 巡看/分享/评论/私信报错处置",
                biliErr > 0,
                () -> shell.pushPlatformMonitor(PlatformMonitorScreen.SCOPE_BILI));
        platformMonitorBox.addView(Ui.divider(activity, t));
        addMonitorEntryRow("抖音独立检测页",
                dyErr > 0 ? ("报错 " + dyErr + " 次") : "会话与工具正常",
                "Cookie 保活核验 · 失效跃迁 · 浏览与作品解析报错处置",
                dyErr > 0,
                () -> shell.pushPlatformMonitor(PlatformMonitorScreen.SCOPE_DOUYIN));
        platformMonitorBox.addView(Ui.divider(activity, t));
        addMonitorEntryRow("AI 核心与容器系统检测页",
                aiErr > 0 ? ("AI 报错 " + aiErr + " 次") : "运行自检正常",
                "大模型限流/超时 · 工具/插件/记忆错误 · 容器进程(rc=137) · 系统保活自检",
                aiErr > 0,
                () -> shell.pushPlatformMonitor(PlatformMonitorScreen.SCOPE_AI_SYSTEM));
    }

    private void addMonitorEntryRow(String title, String badge, String sub, boolean warn, Runnable onClick) {
        LinearLayout row = Ui.row(activity);
        row.setPadding(0, dp(6), 0, dp(6));
        row.setClickable(true);
        row.setOnClickListener(v -> onClick.run());
        LinearLayout left = Ui.column(activity);
        LinearLayout head = Ui.row(activity);
        head.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView pill = Ui.pill(activity, t, badge, warn ? Ui.TONE_WARN : Ui.TONE_NEUTRAL);
        applyPillTone(pill, warn);
        head.addView(pill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        left.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        left.addView(Ui.text(activity, sub + "  →", Theme.T_CAP, t.textSecondary), topMargin(dp(2)));
        row.addView(left, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        platformMonitorBox.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
    }

    private void recoverAllValid() {
        confirmProxyBeforeAction(() -> {
            int triggered = 0;
            QqAuthState qq = host().qqAuthState();
            if (!qq.isOnline() && qq.canQuickLogin && !"kicked-offline".equals(qq.phase) && !"token-expired".equals(qq.phase)) {
                RemoteBridge.hotReconnectQq(activity);
                triggered++;
            }
            for (BotRegistry.Bot b : BotRegistry.list()) {
                for (BotRegistry.Binding row : b.bindings) {
                    if (row.hostedBili() && RemoteBridge.hasBiliSession(activity, b.id, row.id)) {
                        JSONObject bs = RemoteBridge.biliStatus(b.id, row.id);
                        String st = bs.optString("state", "");
                        if (!"verified".equals(st) && !"reauth_required".equals(st)) {
                            RemoteBridge.startBili(activity, b.id, row.id, row.peerId);
                            triggered++;
                        }
                    }
                }
                DouyinSettings.SessionSummary dy = RemoteBridge.douyinSummary(activity, b.id);
                if (dy.saved && !"expired".equals(dy.state)) {
                    new Thread(() -> RemoteBridge.probeDouyin(activity, b.id), "lh-rec-dy").start();
                    triggered++;
                }
            }
            host().toast(triggered > 0
                    ? ("已向 " + triggered + " 个有效会话发起恢复（已失效/无凭据项不尝试）")
                    : "当前所有有效会话均已在线，或仅剩需人工重新登录的账号");
        });
    }

    private void confirmProxyBeforeAction(final Runnable action) {
        boolean hijack;
        if (RemoteBridge.isRemote()) {
            RemoteControlManager rm = RemoteBridge.mgr();
            hijack = rm != null && rm.activeSnapshot().netProxyHijack;
        } else {
            hijack = NetworkRiskDetector.inspect(activity).proxyHijack;
        }
        if (!hijack) {
            action.run();
            return;
        }
        PromptSheet.showConfirm(
                activity,
                "检测到全局代理正在劫持流量",
                "当前设备启用了全局代理/TUN（如 sing-box/Clash），直接连接 QQ 极易触发 -10003 或安全中心踢下线。\n\n建议先在代理软件中将 WhaleOneBot 加入直连白名单。",
                "仍要继续", action,
                "先看绕行规则");
    }

    private void copyBypassRule() {
        try {
            ClipboardManager cm = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
            cm.setPrimaryClip(ClipData.newPlainText("WhaleOneBot 代理绕行规则",
                    NetworkRiskDetector.bypassRuleSnippet(activity.getPackageName())));
            host().toast("已复制 sing-box / Clash 绕行规则到剪贴板");
        } catch (Throwable ignored) {
            host().toast("复制失败");
        }
    }

    private void applyPillTone(TextView pill, boolean warn) {
        pill.setBackground(Drawables.round(
                warn ? 0x26D9534F : Ui.alpha(t.accent, 0.16f),
                warn ? 0x99D9534F : t.ghostStroke,
                dp(1), dp(Theme.R_PILL)));
        pill.setTextColor(warn ? (t.dark ? 0xFFFF8A80 : 0xFFC62828) : t.toneStrong);
    }

    private static String formatTime(long ts) {
        if (ts <= 0L) return "暂无";
        return new SimpleDateFormat("MM-dd HH:mm", Locale.CHINA).format(new Date(ts));
    }

    private LinearLayout.LayoutParams topMargin(int top) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = top;
        return lp;
    }
}
