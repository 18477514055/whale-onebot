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
import java.util.List;
import java.util.Locale;
import java.util.Map;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * [layer: shell-android] 多平台（QQ / B 站 / 抖音）登录健康、网络记录、保活自检与四级重启统一中心。
 */
final class LoginHealthScreen extends Screen {

    private LinearLayout col, tabs, overview, platforms, checks, maintenance, latest;
    private ScrollView scroll;
    private int section;
    private final int[] positions = new int[4];
    private LoginShortcuts shortcuts;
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
    private static final int TIMELINE_MAX_ROWS = 8;
    private static final long TIMELINE_CONTEXT_MS = 5L * 60L * 1000L;

    LoginHealthScreen(AppShell shell) {
        super(shell);
    }

    @Override
    void build() {
        root.removeAllViews();
        scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        root.addView(scroll, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        col = Ui.column(activity);
        col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));
        scroll.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        boolean remote = RemoteBridge.isRemote();
        col.addView(header("监测中心" + (remote ? "（远程）" : "")), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        shortcuts = new LoginShortcuts(shell,col);
        tabs=Ui.column(activity);
        col.addView(tabs,topMargin(dp(Theme.S2)));
        overview=Ui.column(activity); platforms=Ui.column(activity);
        checks=Ui.column(activity); maintenance=Ui.column(activity);
        for(LinearLayout page:new LinearLayout[]{overview,platforms,checks,maintenance}) col.addView(page,Ui.llp(MATCH_PARENT,WRAP_CONTENT));
        latest=Ui.addCard(overview,activity,t,Theme.S2);
        renderLatest();
        TextView sessions=Ui.button(activity,t,"登录记录",true);
        sessions.setOnClickListener(v -> shell.pushLoginArchive());
        TextView archive=Ui.button(activity,t,"故障档案",false);
        archive.setOnClickListener(v -> shell.pushHealthArchive());
        overview.addView(Ui.actionPair(activity,sessions,archive),topMargin(dp(Theme.S2)));

        LinearLayout modeCard = Ui.addCard(maintenance, activity, t, Theme.S3);
        LinearLayout modeHead = Ui.column(activity);
        modeHead.addView(Ui.strong(activity, "全局保活模式", Theme.T_CARD, t.textPrimary));
        modePill = Ui.pill(activity, t, "有限（推荐默认）", Ui.TONE_NEUTRAL);
        modeHead.addView(modePill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        modeCard.addView(modeHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        LinearLayout modeRow = Ui.row(activity);
        modeOffBtn = Ui.button(activity, t, "关闭", false);
        modeOffBtn.setOnClickListener(v -> applyGlobalMode(KeepAliveProfile.MODE_OFF));
        modeLimitedBtn = Ui.button(activity, t, "有限", true);
        modeLimitedBtn.setOnClickListener(v -> applyGlobalMode(KeepAliveProfile.MODE_LIMITED));
        modeFullBtn = Ui.button(activity, t, "全面", false);
        modeFullBtn.setOnClickListener(v -> applyGlobalMode(KeepAliveProfile.MODE_FULL));
        modeRow.addView(modeOffBtn, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 0.9f));
        LinearLayout.LayoutParams ml2 = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1.1f);
        ml2.leftMargin = dp(Theme.S2);
        modeRow.addView(modeLimitedBtn, ml2);
        LinearLayout.LayoutParams ml3 = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1.2f);
        ml3.leftMargin = dp(Theme.S2);
        modeRow.addView(modeFullBtn, ml3);
        modeCard.addView(modeRow, topMargin(dp(Theme.S2)));

        modeDescText = Ui.text(activity, "", Theme.T_CAP, t.textSecondary);
        modeCard.addView(modeDescText, topMargin(dp(Theme.S2)));

        modeQuotaText = Ui.text(activity, "", Theme.T_CAP, t.textSecondary);
        modeCard.addView(modeQuotaText, topMargin(dp(4)));

        tuningToggleBtn = Ui.button(activity, t, "详细精准调配 ▾", false);
        tuningToggleBtn.setOnClickListener(v -> {
            tuningExpanded = !tuningExpanded;
            lastProfileSig = "";
            syncTuningVisibility();
            refresh();
        });
        resetLimitedBtn = Ui.button(activity, t, "恢复有限默认", false);
        resetLimitedBtn.setOnClickListener(v -> resetToLimitedDefaults());
        modeCard.addView(Ui.actionPair(activity,tuningToggleBtn,resetLimitedBtn), topMargin(dp(Theme.S2)));

        tuningBox = Ui.column(activity);
        tuningBox.setVisibility(View.GONE);
        modeCard.addView(tuningBox, topMargin(dp(Theme.S2)));

        // 1.5 「1+N」各平台独立检测入口卡（双向直达，实时呈现各平台未解决报错数）
        LinearLayout subMonCard = Ui.addCard(overview, activity, t, Theme.S3);
        subMonCard.addView(Ui.strong(activity, "平台与核心", Theme.T_CARD, t.textPrimary));
        platformMonitorBox = Ui.column(activity);
        subMonCard.addView(platformMonitorBox, topMargin(dp(Theme.S2)));

        // 2. 三平台在线健康与一键恢复卡
        LinearLayout platCard = Ui.addCard(platforms, activity, t, Theme.S3);
        LinearLayout platHead = Ui.row(activity);
        platHead.addView(Ui.strong(activity, "账号与连接", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        platCard.addView(platHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        platBox = Ui.column(activity);
        platCard.addView(platBox, topMargin(dp(Theme.S2)));

        recoverAllBtn = Ui.button(activity, t, "请求恢复或核验各平台会话", true);
        recoverAllBtn.setOnClickListener(v -> recoverAllValid());


        // 3. 手动控制与四级精细重启控制台
        LinearLayout rstCard = Ui.addCard(maintenance, activity, t, Theme.S3);
        rstCard.addView(Ui.strong(activity, "手动恢复与重启", Theme.T_CARD, t.textPrimary), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        rstCard.addView(Ui.text(activity, "日常优先使用「关闭 QQ / 打开 QQ」；L1/L2 不打断容器与 B 站。", Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

        rstCard.addView(recoverAllBtn,topMargin(dp(Theme.S2)));
        // 3a. 关闭 QQ / 打开 QQ 主位
        TextView stopQqBtn = Ui.button(activity, t, "关闭 QQ", false);
        stopQqBtn.setOnClickListener(v -> PromptSheet.showConfirm(
                activity, "关闭 QQ？",
                "只停掉 QQ（机器人）进程：容器与 Agent 继续运行，登录态原地保留。"
                        + "关闭后不会被任何自动逻辑拉起，要恢复请点「打开 QQ」。",
                "关闭 QQ", () -> host().stopQqOnly(), "取消"));
        TextView startQqBtn = Ui.button(activity, t, "打开 QQ", true);
        startQqBtn.setOnClickListener(v -> confirmProxyBeforeAction(() -> host().startQqOnly()));
        rstCard.addView(Ui.actionPair(activity,stopQqBtn,startQqBtn), topMargin(dp(Theme.S2)));
        rstCard.addView(Ui.text(activity,
                "「打开 QQ」只启动进程。需要二维码时，请在 QQ 启动页手动获取。",
                Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

        TextView lvl1Btn = Ui.button(activity, t, "L1 · QQ 进程内热重连", false);
        lvl1Btn.setOnClickListener(v -> confirmProxyBeforeAction(() -> {
            RemoteBridge.hotReconnectQq(activity);
            host().toast("已下发 QQ 进程内热重连（不断容器与 B 站）");
        }));
        TextView lvl2Btn = Ui.button(activity, t, "L2 · 仅重启 QQ", false);
        lvl2Btn.setOnClickListener(v -> confirmProxyBeforeAction(() -> host().restartQqOnly()));
        rstCard.addView(Ui.actionPair(activity,lvl1Btn,lvl2Btn), topMargin(dp(Theme.S2)));

        TextView lvl3Btn = Ui.button(activity, t, "L3 · 重载 Agent 本体", false);
        lvl3Btn.setOnClickListener(v -> {
            RemoteBridge.restartAgentOnly(activity);
            host().toast("已请求重载 Agent，请核对后续状态");
        });
        TextView lvl4Btn = Ui.button(activity, t, "L4 · 整容器全链路重启", false);
        lvl4Btn.setOnClickListener(v -> PromptSheet.showConfirm(
                activity, "确认整容器全链路重启？",
                "将依次重启整个 proot 容器、QQ 与各平台服务（短暂中断约数秒）。",
                "确认重启", () -> host().restartFullContainer(), "取消"));
        rstCard.addView(Ui.actionPair(activity,lvl3Btn,lvl4Btn), topMargin(dp(Theme.S2)));

        // 4. 网络接口与路由排查卡
        LinearLayout netCard = Ui.addCard(checks, activity, t, Theme.S3);
        LinearLayout netHead = Ui.row(activity);
        netHead.addView(Ui.strong(activity, "网络接口与路由记录", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        netPill = Ui.pill(activity, t, "检测中…", Ui.TONE_NEUTRAL);
        netHead.addView(netPill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        netCard.addView(netHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        netDetail = Ui.text(activity, "正在检测 Wi-Fi / 移动网络 / Tailscale 与代理 TUN 状态…", Theme.T_CAP, t.textSecondary);
        netCard.addView(netDetail, topMargin(dp(Theme.S2)));

        TextView copyRuleBtn = Ui.button(activity, t, "复制 sing-box/Clash 绕行规则", false);
        copyRuleBtn.setOnClickListener(v -> copyBypassRule());
        TextView vpnSetBtn = Ui.button(activity, t, "VPN 设置", false);
        vpnSetBtn.setOnClickListener(v -> {
            try { activity.startActivity(new Intent(Settings.ACTION_VPN_SETTINGS)); }
            catch (Throwable ignored) { host().toast("请从系统设置打开 VPN 管理"); }
        });
        netCard.addView(Ui.actionPair(activity,copyRuleBtn,vpnSetBtn),topMargin(dp(Theme.S2)));

        // 5. 系统保活自检仪卡
        LinearLayout keepCard = Ui.addCard(checks, activity, t, Theme.S3);
        LinearLayout keepHead = Ui.row(activity);
        keepHead.addView(Ui.strong(activity, "系统保活自检仪", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        keepScoreText = Ui.pill(activity, t, "-- 分", Ui.TONE_NEUTRAL);
        keepHead.addView(keepScoreText, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        keepCard.addView(keepHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        keepListBox = Ui.column(activity);
        keepCard.addView(keepListBox, topMargin(dp(Theme.S2)));

        // 6. 故障、下线档案概览与双轨诊断包（Q6 拍板：精炼概览卡 + 进入独立全屏专页）
        LinearLayout tlCard = Ui.addCard(overview, activity, t, Theme.S3);
        LinearLayout tlHead = Ui.row(activity);
        tlHead.addView(Ui.strong(activity, "收发与提醒", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        timelinePill = Ui.pill(activity, t, "读取中…", Ui.TONE_NEUTRAL);
        tlHead.addView(timelinePill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        tlCard.addView(tlHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        timelineBox = Ui.column(activity);
        tlCard.addView(timelineBox, topMargin(dp(Theme.S2)));
        thrNote = Ui.text(activity, "", Theme.T_CAP, t.textSecondary);
        tlCard.addView(thrNote, topMargin(dp(Theme.S2)));

        LinearLayout exports=Ui.addCard(maintenance,activity,t,Theme.S3);
        MonitorViews.line(exports,t,"导出诊断快报",true);
        LinearLayout exportRow = Ui.row(activity);
        TextView exportBtn = Ui.button(activity, t, "24 小时", false);
        exportBtn.setOnClickListener(v -> triggerExportBundle(exportBtn, 1));
        TextView export3Btn = Ui.button(activity, t, "3 天", false);
        export3Btn.setOnClickListener(v -> triggerExportBundle(export3Btn, 3));
        TextView export7Btn = Ui.button(activity, t, "7 天", false);
        export7Btn.setOnClickListener(v -> triggerExportBundle(export7Btn, 7));
        exportRow.addView(exportBtn, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1.5f));
        LinearLayout.LayoutParams e3lp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 0.85f);
        e3lp.leftMargin = dp(6);
        exportRow.addView(export3Btn, e3lp);
        LinearLayout.LayoutParams e7lp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 0.85f);
        e7lp.leftMargin = dp(6);
        exportRow.addView(export7Btn, e7lp);
        exports.addView(exportRow, topMargin(dp(Theme.S2)));

        selectSection(section);
        lastSig = "";
        lastProfileSig = "";
        refresh();
    }

    private void selectSection(int next) {
        positions[section]=scroll.getScrollY();
        section=next;
        tabs.removeAllViews();
        tabs.addView(MonitorViews.choices(activity,t,new String[]{"总览","平台","自检","维护"},section,this::selectSection));
        LinearLayout[] pages={overview,platforms,checks,maintenance};
        for(int i=0;i<pages.length;i++) pages[i].setVisibility(i==next ? View.VISIBLE : View.GONE);
        scroll.post(() -> { if(section==next)scroll.scrollTo(0,positions[next]); });
    }

    private void renderLatest() {
        latest.removeAllViews();
        if(cachedArchive==null && cachedArchiveAt!=0) MonitorViews.line(latest,t,"档案暂不可读，请打开故障档案刷新",false);
        else MonitorViews.latest(latest,t,cachedArchive);
        if(cachedArchive!=null && !cachedArchive.segments.isEmpty()) {
            latest.addView(Ui.divider(activity,t));
            MonitorViews.line(latest,t,"近 7 天 · 按登录起点统计",false);
            MonitorViews.line(latest,t,MonitorViews.breakdown(cachedArchive),true);
        }
    }

    @Override
    void refresh() {
        super.refresh();
        final boolean remote = RemoteBridge.isRemote();
        RemoteControlManager rm = RemoteBridge.mgr();
        RemoteControlManager.RemoteSnapshot snap = (remote && rm != null) ? rm.activeSnapshot() : null;

        // 0. 更新全局三档模式与精准调配卡（支持本机与远程同步）
        KeepAliveProfile prof = readCurrentProfile(remote, snap);
        String pSig = prof.mode + "|" + prof.isCustomizedFromLimited()
                + "|" + prof.autoStartOnBoot + "|" + prof.watchdogEnabled + "|" + prof.watchdogFusePerDay
                + "|" + prof.networkRecoveryWake + "|" + prof.probeMode + "|" + prof.probeIntervalSec
                + "|" + prof.msfDownHoldSec + "|" + prof.inboundSilenceSec + "|" + prof.heartbeatFreezeSec
                + "|" + prof.silenceThresholdMin + "|" + prof.maxGentleAttempts + "|" + prof.notifyAroundClock
                + "|" + tuningExpanded + "|" + remote;
        if (!pSig.equals(lastProfileSig)) {
            lastProfileSig = pSig;
            renderModeCard(prof);
        }

        // 1. 更新网络与保活自检
        if (remote && (snap == null || !LoginShortcutPolicy.fresh(snap.updatedAt,System.currentTimeMillis()))) {
            if (netPill != null) netPill.setText("远端记录未知");
            if (netDetail != null) netDetail.setText("尚未读取到被控机网络记录");
            if (keepScoreText != null) keepScoreText.setText("未知");
            if (keepListBox != null) keepListBox.removeAllViews();
        } else if (remote) {
            int nLevel = snap.netRiskLevel;
            String nBadge = snap.netRiskBadge.isEmpty() ? "远端记录未知" : nLevel == NetworkRiskLogic.RISK_OFFLINE
                    ? "未见可用网络" : nLevel == NetworkRiskLogic.RISK_PROXY_HIJACK ? "网络配置待核对" : "远端网络记录";
            if (netPill != null) {
                netPill.setText(nBadge);
                applyPillTone(netPill, nLevel == NetworkRiskLogic.RISK_PROXY_HIJACK || nLevel == NetworkRiskLogic.RISK_OFFLINE);
            }
            if (netDetail != null) {
                netDetail.setText("请在被控机核对网络接口及路由设置。");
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
        if(shortcuts!=null) shortcuts.refresh(qq,contRun);
        String peer = archivePeer();
        if (!peer.equals(cachedPeer)) {
            cachedPeer = peer;
            cachedArchive = null;
            cachedGroupedChat = null;
            cachedArchiveAt = 0L;
            renderLatest();
            lastSig = "";
        }
        sig.append(peer).append('|').append(qq.shortBadge(contRun)).append('|').append(qq.monitorDetail(contRun)).append('|');
        sig.append(contRun).append('|').append(qq.phase).append('|').append(qq.uin).append('|').append(qq.offlineReason)
                .append("|stale:").append(qq.snapshotStale).append(':').append(qq.snapshotAgeMs / 30000L)
                .append("|sil:").append(prof.silenceThresholdMin);
        if(shortcuts==null)return;
        shortcuts.appendSignature(sig);
        boolean qqRunning=contRun && (remote ? shortcuts.remoteSnapshot()!=null && shortcuts.remoteSnapshot().botRunning
                : ContainerService.botRunning() && !ContainerService.isQqStoppedByUser());
        sig.append("|running:").append(qqRunning);
        ContainerService.HealthMirror health = remote ? ContainerService.HealthMirror.empty("远程模式下不读取本机时间线") : readHealthMirrorQuiet();
        sig.append("|h:").append(health.auth.silenceVerdict)
                .append(':').append(health.auth.onlineMs)
                .append(':').append(health.auth.inboundMessages)
                .append(':').append(health.auth.outboundOk)
                .append(':').append(health.auth.outboundFail)
                .append(':').append(health.auth.heartbeatAgeMs)
                .append(':').append(health.auth.writerState)
                .append(':').append(health.note)
                .append(':').append(health.readOffset)
                .append(':').append(timelineOpenKey)
                .append(':').append(health.events.size())
                .append(':').append(health.events.isEmpty() ? 0L : health.events.get(0).tsWall);
        String s = sig.toString();
        if (!s.equals(lastSig)) {
            lastSig = s;
            renderPlatforms(qqRunning, qq);
            renderPlatformMonitorGrid(qqRunning, qq);
            if (!remote) renderProtocolReads(health.events);
            renderTimeline(health);
            if (thrNote != null) {
                long ms = remote
                        ? prof.silenceThresholdMs()
                        : com.whaleonebot.ContainerService.readHealthConfigSilenceMs(activity.getFilesDir(), prof.silenceThresholdMs());
                thrNote.setText("当前静默观测窗口：" + (ms / 60_000L)
                        + " 分钟，可在「维护」中调整。");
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
        RemoteControlManager rm = RemoteBridge.mgr();
        KeepAliveProfile cur = readCurrentProfile(RemoteBridge.isRemote(), rm != null ? rm.activeSnapshot() : null);
        if (targetMode.equals(cur.mode)) return;
        KeepAliveProfile next = cur.withMode(targetMode);
        String msg;
        if (KeepAliveProfile.MODE_OFF.equals(targetMode)) {
            msg = "已切换为「关闭」：只观测与留证，不做任何自动恢复";
        } else if (KeepAliveProfile.MODE_FULL.equals(targetMode)) {
            msg = "已切换为「全面」：除恢复已退出的独立组件外，再处理有确证的独立组件挂起；仍不会自动登录 QQ";
        } else {
            msg = "已切换为「有限」：只恢复确切已退出的独立组件；不会自动登录 QQ";
        }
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

    private void renderModeCard(final KeepAliveProfile prof) {
        if (modePill != null) {
            modePill.setText(prof.modeDisplayTitle());
            applyPillTone(modePill, prof.isOff());
        }
        styleModeButton(modeOffBtn, prof.isOff(), false);
        styleModeButton(modeLimitedBtn, prof.isLimited(), false);
        styleModeButton(modeFullBtn, prof.isFull(), false);

        if (modeDescText != null) {
            if (prof.isOff()) {
                modeDescText.setText("当前为【关闭】：只做观测与留证，不自动恢复任何组件；QQ 登录只在你点击时发生。");
            } else if (prof.isFull()) {
                modeDescText.setText("全面模式还会核对独立组件挂起并限制恢复次数。QQ 仍受原有会话保护规则约束，不自动登录。");
            } else {
                modeDescText.setText("有限模式恢复已退出的独立组件。连续票据错误且收发静默达到条件时，QQ 会话会停止并等待人工登录。");
            }
        }
        if (modeQuotaText != null) {
            modeQuotaText.setText("三档均不自动登录 QQ。监测提醒本身不会触发重登。后台运行和开机恢复请在本机设置中选择。");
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
                    "当前处于「关闭」：不自动恢复任何组件。下方开关只在你切回「有限」或「全面」后才生效。",
                    Theme.T_CAP, t.textSecondary), topMargin(dp(Theme.S2)));
        }

        addTuningSectionHeader("一、后台恢复");
        tuningBox.addView(Ui.text(activity, "后台运行由本机设置管理。关闭自愈后不再自动恢复，已启动的服务不会因此停止。",
                Theme.T_CAP, t.textSecondary), topMargin(dp(Theme.S2)));

        // 分组 2：观测门槛
        addTuningSectionHeader("二、观测门槛（只影响判定与留证，不触发登录）");
        addChoiceTuningRow(
                "QQ 长连接断开观测窗口",
                "记录长连接断开持续时间；单凭断开不能判断登录失效。",
                new String[]{"2 分钟", "3 分钟(默认)", "5 分钟"},
                new int[]{120, 180, 300}, prof.msfDownHoldSec, autoEditable,
                v -> saveProfile(prof.withMsfDownHoldSec(v),
                        "断链持续门槛 -> " + (v / 60) + " 分钟",
                        "断链持续门槛已设为 " + (v / 60) + " 分钟"));
        addChoiceTuningRow(
                "QQ 入站静默观测窗口",
                "记录未见入站消息的时长；单凭静默不能判断登录失效。",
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

        // 分组 3：提醒
        addTuningSectionHeader("三、提醒");
        addBoolTuningRow(
                "全天高优先级离线提醒",
                "QQ 会话失效、需要人工登录时全天推送高优系统通知。",
                prof.notifyAroundClock, autoEditable,
                v -> saveProfile(prof.withNotifyAroundClock(v),
                        "全天高优先级离线提醒 -> " + (v ? "开启" : "关闭"),
                        "全天高优先级离线提醒已" + (v ? "开启" : "关闭")));

        tuningBox.addView(Ui.text(activity,
                "硬边界（不可调松）：任何一档都不自动登录 QQ、都不自动刷二维码、都不对在线会话强掐网。",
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
        LinearLayout.LayoutParams lp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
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
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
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
    private String cachedPeer = "";

    private static String archivePeer() {
        RemoteControlManager rm = RemoteBridge.mgr();
        return RemoteBridge.isRemote() ? "remote:" + (rm == null ? "" : rm.activePeerId()) : "local";
    }

    private void refreshArchiveSummaryAsync() {
        final long now = System.currentTimeMillis();
        if (archiveFetching || (now >= cachedArchiveAt && now - cachedArchiveAt < 30000L)) return;
        archiveFetching = true;
        final String requestedPeer = archivePeer();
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
                if (!requestedPeer.equals(archivePeer())) { lastSig = ""; refresh(); return; }
                cachedArchive = fRep;
                cachedGroupedChat = fGrp;
                cachedArchiveAt = System.currentTimeMillis();
                renderLatest();
                lastSig = "";
                refresh();
            });
        }, "whale-lh-archive-preview").start();
    }

    /** 本机镜像已按时间、序号倒序排列。每类只取最近一次，避免连续读图淹没转发。 */
    private void renderProtocolReads(List<ContainerService.HealthEvent> events) {
        if (platformMonitorBox == null) return;
        platformMonitorBox.addView(Ui.divider(activity, t));
        platformMonitorBox.addView(Ui.strong(activity, "QQ 协议读取 · 本机镜像中各类最近一次",
                Theme.T_BODY, t.textPrimary), topMargin(dp(Theme.S2)));
        List<String> shown = new ArrayList<>();
        SimpleDateFormat clock = new SimpleDateFormat("MM-dd HH:mm:ss", Locale.CHINA);
        for (ContainerService.HealthEvent event : events) {
            ContainerService.ProtocolRead read = event.protocolRead;
            if (read == null || shown.contains(read.action)) continue;
            shown.add(read.action);
            String at = event.tsWall > 0 ? clock.format(new Date(event.tsWall)) : "时间未知";
            platformMonitorBox.addView(Ui.strong(activity, read.action + " · " + read.stage,
                    Theme.T_CAP, t.textPrimary), topMargin(dp(Theme.S2)));
            platformMonitorBox.addView(Ui.text(activity, at + " · " + read.codes, Theme.T_CAP, t.textSecondary));
        }
        if (shown.isEmpty()) {
            platformMonitorBox.addView(Ui.text(activity, "当前镜像未见图片、视频或合并转发的读取结果。",
                    Theme.T_CAP, t.textSecondary), topMargin(dp(Theme.S1)));
        }
        platformMonitorBox.addView(Ui.text(activity,
                "返回链接不代表已下载，文件落盘也不代表模型已看懂。返回转发节点不代表已读到全文。"
                        + "\n旧版群拍返回 0 不证明对方可见。",
                Theme.T_CAP, t.textSecondary), topMargin(dp(Theme.S2)));
    }

    private ContainerService.HealthMirror readHealthMirrorQuiet() {
        try {
            return ContainerService.readHealthMirror(activity.getFilesDir());
        } catch (Throwable t) {
            return ContainerService.HealthMirror.empty("读取健康镜像异常：" + t);
        }
    }

    /**
     * D290 静默时间线：逐条展示最近事件（code / 时间 / 阈值 / 实际值 / evidence 标记）。
     *
     * <p>铁律：`evidence=unknown` **只能显示成「不知道」**，不得渲染成原因；
     * 读不到就写「没有数据」，不得拿「一切正常」冒充。
     */
    private void renderTimeline(ContainerService.HealthMirror health) {
        if (timelineBox == null) return;
        timelineBox.removeAllViews();
        QqAuthState auth = RemoteBridge.isRemote() ? host().qqAuthState() : health.auth;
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
        if (!auth.hasHealthData()) sum.append("未读取到收发计数");
        else sum.append("入站 ").append(auth.inboundMessages)
                .append(" · 成功返回记录 ").append(auth.outboundOk)
                .append(" · 失败 ").append(auth.outboundFail)
                .append(" · 业务段累计 ").append(auth.onlineMs > 0 ? ms(auth.onlineMs) : "未知")
                .append(" · 心跳 ").append(auth.heartbeatAgeMs > 0 ? (ms(auth.heartbeatAgeMs) + "前") : "未知")
                .append(" · writer ").append(auth.writerState.isEmpty() ? "未知" : auth.writerState);
        timelineBox.addView(Ui.text(activity, sum.toString(), Theme.T_CAP, t.textSecondary));
        timelineBox.addView(Ui.text(activity,
                        "最近一次出站成功记录（非送达证明）：" + (auth.lastOutboundOkAt > 0 ? formatTime(auth.lastOutboundOkAt) : "未知")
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
                                    + " · 测试观测 " + as.todayObserved + " · 累计事件 " + as.totalEvents + " 条 / 聚合 " + as.totalIncidents + " 组"
                                    + (as.partial ? "（记录不完整）" : ""),
                            Theme.T_CAP, t.textPrimary),
                    topMargin(dp(Theme.S1)));
            timelineBox.addView(Ui.text(activity,
                            "已闭合登录段记录跨度：中位 " + HealthArchiveEngine.spanText(as.medianOnlineMs)
                                    + " · 最长 " + HealthArchiveEngine.spanText(as.maxOnlineMs)
                                    + " · 已标注事故 " + as.totalAnnotated,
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
                int shown = 0;
                for (int i = 0; i < cachedArchive.incidents.size() && shown<3; i++) {
                    HealthArchiveEngine.Incident inc = cachedArchive.incidents.get(i);
                    if (!inc.isOffline && !inc.isError && HealthArchiveEngine.SEV_INFO.equals(inc.severity)) continue;
                    shown++;
                    timelineBox.addView(Ui.divider(activity, t));
                    LinearLayout row = Ui.column(activity);
                    row.setPadding(0, dp(4), 0, dp(4));
                    row.setClickable(true);
                    row.setOnClickListener(v -> shell.pushHealthArchive());
                    row.addView(Ui.strong(activity,
                            "[" + HealthArchiveEngine.severityLabelZh(inc.severity) + " · "
                                    + HealthArchiveEngine.domainLabel(inc.domain) + "] " + inc.titleZh,
                            Theme.T_CAP, t.textPrimary));
                    String sub = inc.rawCodeKey + " · 关联事件 " + inc.count + " 条"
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
                            "尚未读取到当日事件记录，当前状态待核对。",
                            Theme.T_CAP, t.textSecondary),
                    topMargin(dp(Theme.S2)));
            return;
        }

        // 镜像没有代次与直接引用，逐条显示，不按指纹折叠。
        // ★ 分级（用户口径：人只需知道必须知道的，其余交给 AI 查）：
        //   默认只列「人必须知道」的事件；内部观测（心跳/入站出站/探活/自检采样/启动）折叠成一行计数。
        List<ContainerService.HealthEvent> relevant = new ArrayList<>();
        int internalCount = 0;
        for (ContainerService.HealthEvent ev : health.events) {
            if (!humanRelevant(ev.code)) { internalCount += 1; continue; }
            relevant.add(ev);
        }
        if (relevant.isEmpty() && internalCount > 0) {
            timelineBox.addView(Ui.text(activity,
                            "当前镜像没有匹配的提醒。另有 " + internalCount + " 条其他记录。",
                            Theme.T_CAP, t.textSecondary),
                    topMargin(dp(Theme.S2)));
            return;
        }

        for (int index = 0; index < relevant.size(); index++) {
            if (index >= TIMELINE_MAX_ROWS) {
                timelineBox.addView(Ui.text(activity,
                                "还有 " + (relevant.size() - index) + " 条更早记录未显示。",
                                Theme.T_CAP, t.textSecondary),
                        topMargin(dp(Theme.S2)));
                break;
            }
            timelineBox.addView(Ui.divider(activity, t));
            ContainerService.HealthEvent newest = relevant.get(index);

            LinearLayout head = Ui.row(activity);
            head.setPadding(0, dp(6), 0, dp(6));
            LinearLayout headCol = Ui.column(activity);
            headCol.addView(Ui.strong(activity, newest.code.isEmpty() ? "（无 code）" : newest.code,
                    Theme.T_BODY, t.textPrimary));
            headCol.addView(Ui.text(activity,
                            "指纹 " + (newest.fp.isEmpty() ? "无" : newest.fp)
                                    + " · 记录于 " + formatTime(newest.tsWall),
                            Theme.T_CAP, t.textSecondary),
                    topMargin(dp(2)));
            head.addView(headCol, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            boolean evWarn = !"observed".equals(newest.evidence);
            TextView evPill = Ui.pill(activity, t, evidenceBadge(newest.evidence),
                    evWarn ? Ui.TONE_WARN : Ui.TONE_NEUTRAL);
            applyPillTone(evPill, evWarn);
            head.addView(evPill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
            timelineBox.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

            addTimelineEventRow(newest, health.events);
        }
        if (internalCount > 0) {
            timelineBox.addView(Ui.text(activity,
                            "另有 " + internalCount
                                    + " 条其他记录未列出。",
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
            case "STORAGE_LOW": case "FD_PRESSURE": case "WRITER_BACKLOG": case "WRITER_DEGRADED":
            case "SESSION_SAMPLE_GAP": case "TICKET_TRAFFIC_PENDING": case "LOOP_DELAY_HIGH":
            case "KICKED_OFFLINE":           // 被踢下线
            case "TOKEN_EXPIRED":            // 票据过期
            case "QQ_PROCESS_STOPPED_AWAITING_USER": // 这次退出是有意止损，不是崩溃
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
            return "不知道，请核对原始记录";
        }
        if ("inferred".equals(ev.evidence)) {
            return "历史推断，非事实结论";
        }
        if ("observed".equals(ev.evidence)) {
            return "原记录标记为实测";
        }
        return "证据标记缺失（不可当事实）";
    }

    private static String silenceLabel(String verdict) {
        if ("SILENCE_NONE".equals(verdict)) return "有收发记录";
        if ("SILENT_NO_REPLY".equals(verdict)) return "有入站无成功出站记录";
        if ("INBOUND_STALL_SUSPECT".equals(verdict)) return "窗口内未见入站";
        if ("QUIET_IDLE".equals(verdict)) return "无收发记录";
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
        // 过期不能证明在线；有明确的会话失效或平台下线事件时，保留该故障并另标快照年龄。
        boolean qqStale = qq.snapshotStale;
        boolean qqWarn = qqStale || !contRun || qq.isOfflineAlert() || "degraded".equals(qq.phase)
                || qq.isMsfDisconnected() || qq.isSsoTicketInvalid() || qq.isAnomalyDegraded() || !qq.silenceAlertBadge().isEmpty();
        String qqBadge = RemoteBridge.isRemote() ? shortcuts.badge(null,BotRegistry.P_QQ).label : qq.shortBadge(contRun);
        String qqDetail = qq.monitorDetail(contRun) + (!qqStale && !qq.hasConfirmedSessionEnd() && qq.lastHealthyAt > 0
                ? ("\n上次探活：" + formatTime(qq.lastHealthyAt) + " · 本机快登记录：" + qq.quickRecordLabel())
                : "");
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
                boolean ok = BiliPlatformState.verified(st, row.accountId, bs.optString("selfId"));
                String label = BiliPlatformState.label(st, row.accountId, bs.optString("selfId"));
                addPlatformRow(
                        "bilibili · " + b.name + " (UID " + row.accountId + ")",
                        ok ? "在线已核验" : label,
                        "状态记录：" + bs.optString("state", "未知"),
                        !ok && !"stopped".equals(st),
                        ok ? "热重启" : "去处理",
                        () -> {
                            if (ok) {
                                RemoteBridge.restartBili(activity, b.id, row.id, row.peerId);
                                host().toast("正在独立热重启 B 站 UID " + row.accountId);
                            } else {
                                shell.pushBiliAccounts(b.id, "login:" + row.id);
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
            boolean goLogin = !dy.saved || LoginShortcutPolicy.douyin(dy.saved,dy.state).action;
            dyCount++;
            platBox.addView(Ui.divider(activity, t));
            String badge = !dy.saved ? "未见登录记录"
                    : ("verified".equals(dy.state) || dy.verified ? "已核验记录"
                    : ("expired".equals(dy.state) ? "失效记录待核对" : "已保存待核验"));
            String sub = !dy.saved ? "请在抖音页核对登录状态"
                    : ((!dy.nickname.isEmpty() ? dy.nickname + " · " : "") + "上次探活 " + formatTime(dy.lastCheckAt)
                    + (dy.lastError.isEmpty() ? "" : "\n有错误记录，请核对原始返回"));
            addPlatformRow(
                    "抖音 · " + b.name,
                    badge,
                    sub,
                    dy.saved && "expired".equals(dy.state),
                    goLogin ? "去登录" : "核验",
                    () -> {
                        if (!goLogin) {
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
        MonitorViews.line(left,t,title,true);
        MonitorViews.line(left,t,(warn ? "请核对 · " : "") + badge,false);
        left.addView(Ui.text(activity, detail, Theme.T_CAP, t.textSecondary), topMargin(dp(4)));
        row.addView(left, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

        TextView act = Ui.button(activity, t, btnText, false);
        act.setOnClickListener(v -> onClick.run());
        LinearLayout.LayoutParams alp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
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

        addMonitorEntryRow("QQ",
                shortcuts.badge(null,BotRegistry.P_QQ).label + (qqChatErr > 0 ? " · 聊天报错 " + qqChatErr : ""),
                "连接态 · 登录段记录 · 会话观测 · 收发统计 · 聊天报错与待对账",
                qq.snapshotStale || qq.isOfflineAlert() || qq.isSsoTicketInvalid() || qq.isMsfDisconnected()
                        || qq.isAnomalyDegraded() || !qq.silenceAlertBadge().isEmpty()
                        || "degraded".equals(qq.phase) || qqChatErr > 0,
                () -> shell.pushPlatformMonitor(PlatformMonitorScreen.SCOPE_QQ));
        platformMonitorBox.addView(Ui.divider(activity, t));
        addMonitorEntryRow("B 站",
                shortcuts.badge(null,BotRegistry.P_BILIBILI).label + (byPf == null ? " · 尚无统计" : " · 报错记录 " + biliErr + " 次"),
                "托管账号核验 · 登录状态变化 · 巡看/分享/评论/私信报错处置",
                biliErr > 0,
                () -> shell.pushPlatformMonitor(PlatformMonitorScreen.SCOPE_BILI));
        platformMonitorBox.addView(Ui.divider(activity, t));
        addMonitorEntryRow("抖音",
                shortcuts.badge(null,BotRegistry.P_DOUYIN).label + (byPf == null ? " · 尚无统计" : " · 报错记录 " + dyErr + " 次"),
                "Cookie 保活核验 · 失效跃迁 · 浏览与作品解析报错处置",
                dyErr > 0,
                () -> shell.pushPlatformMonitor(PlatformMonitorScreen.SCOPE_DOUYIN));
        platformMonitorBox.addView(Ui.divider(activity, t));
        addMonitorEntryRow("AI 核心与容器",
                byPf == null ? "尚无统计" : "AI 报错记录 " + aiErr + " 次",
                "大模型调用 · 工具/插件/记忆错误 · 容器进程 · 系统保活自检",
                aiErr > 0,
                () -> shell.pushPlatformMonitor(PlatformMonitorScreen.SCOPE_AI_SYSTEM));
    }

    private void addMonitorEntryRow(String title, String badge, String sub, boolean warn, Runnable onClick) {
        LinearLayout row = Ui.row(activity);
        row.setPadding(0, dp(6), 0, dp(6));
        row.setClickable(true);
        row.setOnClickListener(v -> onClick.run());
        LinearLayout left = Ui.column(activity);
        MonitorViews.line(left,t,title,true);
        MonitorViews.line(left,t,(warn ? "请核对 · " : "") + badge,false);
        row.setMinimumHeight(dp(Theme.TOUCH)); row.setFocusable(true); Ui.press(row,0.985f);
        left.addView(Ui.text(activity, sub, Theme.T_CAP, t.textSecondary), topMargin(dp(2)));
        row.addView(left, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        row.addView(new IconView(activity,IconView.CHEV_R,t.textSecondary),Ui.llp(dp(20),dp(20)));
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
                    ? ("本次发起 " + triggered + " 个恢复或核验请求，请核对返回状态")
                    : "本次未发起恢复请求，请核对各平台状态");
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
                "网络配置待核对",
                "检测到 VPN 或 DNS 配置标记。请核对本应用的实际网络路径。",
                "仍要继续", action,
                "先不执行");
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
