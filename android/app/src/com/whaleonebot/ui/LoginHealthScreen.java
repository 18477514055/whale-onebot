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
    private TextView netPill;
    private TextView netDetail;
    private TextView keepScoreText;
    private LinearLayout keepListBox;
    private LinearLayout platBox;
    private TextView recoverAllBtn;
    /** D290 静默时间线：容器（只读） */
    private LinearLayout timelineBox;
    private TextView timelinePill;
    /** P4：静默阈值当前值提示（可调 + 留痕）。 */
    private TextView thrNote;
    /** ★ D291 自愈总开关：一个开关停掉全部自动动作（探活/降级/唤醒/自动重启/自动拉起 QQ）。 */
    private TextView selfHealBtn;
    private TextView selfHealNote;
    /** 受总开关联动的其它控件（关掉总开关时一并置灰）。 */
    private final java.util.List<TextView> healDependent = new java.util.ArrayList<>();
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
        col.addView(header("多平台登录健康中心" + (remote ? "（远程）" : "")), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 1. 网络出口与代理劫持排查卡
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

        // 2. 系统保活自检仪卡
        LinearLayout keepCard = Ui.addCard(col, activity, t, Theme.S3);
        LinearLayout keepHead = Ui.row(activity);
        keepHead.addView(Ui.strong(activity, "系统保活自检仪", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        keepScoreText = Ui.pill(activity, t, "-- 分", Ui.TONE_NEUTRAL);
        keepHead.addView(keepScoreText, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        keepCard.addView(keepHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        keepListBox = Ui.column(activity);
        keepCard.addView(keepListBox, topMargin(dp(Theme.S2)));

        // 3. 三平台在线健康与一键恢复卡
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

        // 4. 四级精细快速重启控制台
        LinearLayout rstCard = Ui.addCard(col, activity, t, Theme.S3);
        rstCard.addView(Ui.strong(activity, "四级精细重启与热恢复", Theme.T_CARD, t.textPrimary), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        rstCard.addView(Ui.text(activity, "优先使用级别 1/2，避免打断其他平台与长连接。", Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

        LinearLayout r12 = Ui.row(activity);
        TextView lvl1Btn = Ui.button(activity, t, "L1 · QQ 进程内热重连", true);
        lvl1Btn.setOnClickListener(v -> confirmProxyBeforeAction(() -> {
            RemoteBridge.hotReconnectQq(activity);
            host().toast("已下发 QQ 进程内毫秒级热重连（不断容器与 B 站）");
        }));
        TextView lvl2Btn = Ui.button(activity, t, "L2 · 仅重启 QQ", false);
        lvl2Btn.setOnClickListener(v -> confirmProxyBeforeAction(() -> host().restartQqOnly()));
        r12.addView(lvl1Btn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f));
        LinearLayout.LayoutParams r2lp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        r2lp.leftMargin = dp(Theme.S2);
        r12.addView(lvl2Btn, r2lp);
        rstCard.addView(r12, topMargin(dp(Theme.S3)));

        // 4b. 关闭 QQ / 打开 QQ（两个独立动作，不是热重连也不是重启）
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
                "「关闭」与「打开」是两件独立的事，比热重连可靠：被踢下线后拉不到二维码时，「关闭 QQ」再「打开 QQ」就能重新出码，不必重启整个容器。"
                        + "打开时登录态还在就直接快登；不在就停住等你手动拉码——它不会自己去拉。",
                Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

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

        // 5. D290 静默时间线（只读健康事件镜像：只显示记录，不参与任何判据）
        LinearLayout tlCard = Ui.addCard(col, activity, t, Theme.S3);
        LinearLayout tlHead = Ui.row(activity);
        tlHead.addView(Ui.strong(activity, "静默时间线", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        timelinePill = Ui.pill(activity, t, "读取中…", Ui.TONE_NEUTRAL);
        tlHead.addView(timelinePill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        tlCard.addView(tlHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        tlCard.addView(Ui.text(activity,
                        "按指纹分组，只列事件记录与证据标记，不猜原因：证据缺失一律写「不知道」。点任一条可展开前后 5 分钟上下文。",
                        Theme.T_CAP, t.textSecondary),
                topMargin(dp(4)));
        timelineBox = Ui.column(activity);
        tlCard.addView(timelineBox, topMargin(dp(Theme.S2)));

        // 5.0 ★ D291（2026-11-29 用户裁定）：**自愈总开关**，默认关闭。
        //     用户原话：「代码也不用丢，但可以先把它们整体禁用一下……宁可机器人卡死也不要手动重启，
        //     保持登录态。先测测看这几天究竟有多少由异常卡死引起的。」
        //     关 = 探活 / 降级 / 温和唤醒 / 半死唤醒 / 自动重启或重建 / 容器就绪自动拉起 QQ 全部停摆，只记录事件。
        //     开 = 恢复原有的自愈行为（危险层动作仍受 B2/B4 与每日配额约束）。
        selfHealBtn = Ui.button(activity, t, "自愈机制：读取中…", true);
        selfHealBtn.setOnClickListener(v -> toggleSelfHeal());
        tlCard.addView(selfHealBtn, topMargin(dp(Theme.S2)));
        selfHealNote = Ui.text(activity, "", Theme.T_CAP, t.textSecondary);
        tlCard.addView(selfHealNote, topMargin(dp(4)));

        // 5.1 D290 P4：静默阈值可调。写的是独立配置文件（容器每 3s 整份覆写 bot.json，写那里会被秒清），
        //     每次变更都由 Android 侧落一条 CONFIG_CHANGED 事件（旧值→新值），否则历史数据不可比。
        LinearLayout thrRow = Ui.row(activity);
        TextView thr30 = Ui.button(activity, t, "30 分钟", false);
        thr30.setOnClickListener(v -> applySilenceThreshold(30));
        TextView thr60 = Ui.button(activity, t, "60 分钟", true);
        thr60.setOnClickListener(v -> applySilenceThreshold(60));
        TextView thr120 = Ui.button(activity, t, "120 分钟", false);
        thr120.setOnClickListener(v -> applySilenceThreshold(120));
        thrRow.addView(thr30, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f));
        LinearLayout.LayoutParams thrLp2 = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        thrLp2.leftMargin = dp(Theme.S2);
        thrRow.addView(thr60, thrLp2);
        LinearLayout.LayoutParams thrLp3 = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        thrLp3.leftMargin = dp(Theme.S2);
        thrRow.addView(thr120, thrLp3);
        tlCard.addView(thrRow, topMargin(dp(Theme.S2)));
        thrNote = Ui.text(activity, "", Theme.T_CAP, t.textSecondary);
        tlCard.addView(thrNote, topMargin(dp(4)));
        // 总开关联动清单：这几个是"给自愈用的参数"，总开关关掉时它们没有作用对象，一并置灰。
        healDependent.add(thr30);
        healDependent.add(thr60);
        healDependent.add(thr120);

        // 5.2 D290 P3：一键导出诊断包（切后台线程执行重 IO + 6 项自检，杜绝阻塞 UI 主线程）
        TextView exportBtn = Ui.button(activity, t, "导出诊断包", false);
        exportBtn.setOnClickListener(v -> {
            exportBtn.setEnabled(false);
            exportBtn.setText("正在导出诊断包…");
            final java.io.File files = activity.getFilesDir();
            new Thread(() -> {
                final java.io.File out = com.whaleonebot.HealthBundle.export(activity, files);
                activity.runOnUiThread(() -> {
                    exportBtn.setEnabled(true);
                    exportBtn.setText("导出诊断包");
                    if (out == null) {
                        host().toast("导出失败：诊断目录不可写（不影响机器人运行）");
                    } else {
                        host().toast(com.whaleonebot.HealthBundle.describe(out)
                                + " · 路径 " + out.getAbsolutePath());
                    }
                });
            }, "whale-export-bundle").start();
        });
        tlCard.addView(exportBtn, topMargin(dp(Theme.S2)));

        lastSig = "";
        refresh();
    }

    @Override
    void refresh() {
        super.refresh();
        final boolean remote = RemoteBridge.isRemote();
        RemoteControlManager rm = RemoteBridge.mgr();
        RemoteControlManager.RemoteSnapshot snap = (remote && rm != null) ? rm.activeSnapshot() : null;

        // 1. 更新网络与保活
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

        // 2. 更新三平台状态列表（按内容签名防高频重绘闪烁）
        StringBuilder sig = new StringBuilder();
        QqAuthState qq = host().qqAuthState();
        boolean contRun = host().containerRunning();
        sig.append(contRun).append('|').append(qq.phase).append('|').append(qq.uin).append('|').append(qq.offlineReason)
                .append("|stale:").append(qq.snapshotStale).append(':').append(qq.snapshotAgeMs / 30000L);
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
        // 3. D290 静默时间线：只读镜像（bot.json 的 health 段 + events-*.jsonl 的增量尾部）。
        //    READ 是增量且单次有上限的：不重复整文件解析，也不在主线程上做长 IO。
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
            renderTimeline(health);
            if (thrNote != null) {
                long ms = 60L * 60_000L;
                try {
                    ms = com.whaleonebot.ContainerService.readHealthConfigSilenceMs(
                            activity.getFilesDir(), ms);
                } catch (Throwable ignored) { }
                thrNote.setText("当前静默阈值：" + (ms / 60_000L)
                        + " 分钟 · 变更会留痕（旧值→新值），历史数据可比性自变更点起断裂");
            }
            // 总开关状态随刷新同步（它决定其它开关是否可用）
            boolean healOn = false;
            try { healOn = com.whaleonebot.ContainerService.readHealthConfigSelfHeal(activity.getFilesDir(), false); } catch (Throwable ignored) { }
            syncSelfHealUi(healOn);
        }
    }

    /** 读健康镜像；任何异常都降级成 note，绝不让 UI 崩。 */
    /** P4：写静默阈值 + 留痕（旧值→新值写进 android-events-*.jsonl）。 */
    private void applySilenceThreshold(int minutes) {        final long ms = minutes * 60_000L;
        boolean ok = false;
        try {
            ok = com.whaleonebot.ContainerService.writeHealthConfig(activity.getFilesDir(), ms);
        } catch (Throwable ignored) { }
        host().toast(ok
                ? ("静默阈值已设为 " + minutes + " 分钟（已留痕，容器 60s 内生效）")
                : "写入阈值失败：存储不可写，本次未改动");
        refresh();
    }

    /**
     * ★ D291 自愈总开关：翻转并落盘（保留阈值），同时把联动控件一起同步。
     * 留痕由 {@link ContainerService#setSelfHealEnabled} 写成 CONFIG_CHANGED（旧值→新值）。
     */
    private void toggleSelfHeal() {
        final java.io.File files = activity.getFilesDir();
        boolean cur = false;
        try { cur = com.whaleonebot.ContainerService.readHealthConfigSelfHeal(files, false); } catch (Throwable ignored) { }
        final boolean next = !cur;
        boolean ok = false;
        try { ok = com.whaleonebot.ContainerService.setSelfHealEnabled(files, next); } catch (Throwable ignored) { }
        host().toast(ok
                ? (next ? "自愈机制已开启：探活/唤醒/自动重启恢复工作"
                        : "自愈机制已关闭：只记录，不自动探活/唤醒/重启；要上线请手动点「打开 QQ」")
                : "写入失败：存储不可写，本次未改动");
        syncSelfHealUi(ok ? next : cur);
        refresh();
    }

    /** 总开关与其联动控件的显示同步（关掉时其它相关开关一并置灰，避免"看起来还能用"）。 */
    private void syncSelfHealUi(boolean on) {
        if (selfHealBtn != null) {
            selfHealBtn.setText(on
                    ? "自愈机制：已开启（会自动探活 / 唤醒 / 需要时重启）"
                    : "自愈机制：已关闭（只记录，不自动动）· 点此开启");
        }
        if (selfHealNote != null) {
            selfHealNote.setText(on
                    ? "开启后：探活按「被动优先」执行；判死需三重证据同时成立；自动快登每天最多 1 次；被踢只通知不重连。"
                    : "关闭期间：探活 / 降级 / 温和唤醒 / 半死唤醒 / 自动重启 / 容器就绪自动拉起 QQ 全部停摆，只写事件留证。"
                      + "机器人卡死也不会自动重启——这正是「保持登录态」的代价：要恢复请手动点「打开 QQ」。");
        }
        for (TextView v : healDependent) {
            if (v == null) continue;
            Ui.enabled(v, on);
            v.setAlpha(on ? 1f : 0.45f);
        }
        if (thrNote != null && !on) {
            thrNote.setText("静默阈值（已随总开关停用；开关打开后恢复生效）。");
        }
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
            if (!auth.hasHealthData() && health.events.isEmpty()) {
                badge = "无健康数据";
            } else if (auth.silenceVerdict.isEmpty()) {
                badge = "待结算";
            } else {
                badge = silenceLabel(auth.silenceVerdict);
            }
            timelinePill.setText(badge);
            applyPillTone(timelinePill, "SILENT_NO_REPLY".equals(auth.silenceVerdict)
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
        boolean qqWarn = qqStale || !contRun || qq.isOfflineAlert() || "degraded".equals(qq.phase) || qq.isMsfDisconnected();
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
