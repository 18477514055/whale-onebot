package com.whaleonebot.ui;

import android.app.Activity;
import android.app.ActivityManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import com.whaleonebot.ContainerService;
import com.whaleonebot.BackgroundPolicy;

import java.util.ArrayList;
import java.util.List;

/**
 * [layer: shell-android] 系统保活自检仪：逐项检测 Android 后台长期存活关键条件并提供一键跳转修复。
 */
public final class KeepAliveInspector {

    public static final int ACTION_NONE = 0;
    public static final int ACTION_BATTERY_WHITELIST = 1;
    public static final int ACTION_NOTIFICATION = 3;
    public static final int ACTION_APP_DETAILS = 4;
    public static final int ACTION_BYPASS_PROXY = 6;

    public static final class CheckItem {
        public final String key;
        public final String title;
        public final boolean ok;
        public final String detail;
        public final String fixLabel;
        public final int action;
        public final int weight;

        public CheckItem(String key, String title, boolean ok, String detail,
                         String fixLabel, int action, int weight) {
            this.key = key;
            this.title = title;
            this.ok = ok;
            this.detail = detail;
            this.fixLabel = fixLabel;
            this.action = action;
            this.weight = weight;
        }
    }

    public static final class Summary {
        public final int score;
        public final int passedCount;
        public final int totalCount;
        public final String badge;
        public final NetworkRiskLogic.Report netReport;
        public final List<CheckItem> items;

        public Summary(int score, int passedCount, int totalCount, String badge,
                       NetworkRiskLogic.Report netReport, List<CheckItem> items) {
            this.score = score;
            this.passedCount = passedCount;
            this.totalCount = totalCount;
            this.badge = badge;
            this.netReport = netReport;
            this.items = items;
        }
    }

    private KeepAliveInspector() {
    }

    public static Summary inspect(Context ctx) {
        List<CheckItem> items = new ArrayList<CheckItem>();
        if (ctx == null) {
            return new Summary(0, 0, 0, "未检测", NetworkRiskDetector.inspect(null), items);
        }

        // 1. 忽略电池优化（权重 25）
        boolean batteryOk = false;
        try {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            batteryOk = pm != null && pm.isIgnoringBatteryOptimizations(ctx.getPackageName());
        } catch (Throwable ignored) {}
        items.add(new CheckItem(
                "battery",
                "电池优化白名单（不限制后台）",
                batteryOk,
                batteryOk ? "已允许不受电池优化限制" : "系统可能限制息屏后的后台活动",
                "查看设置",
                ACTION_BATTERY_WHITELIST,
                25
        ));

        boolean background = BackgroundPolicy.enabled(ctx);
        items.add(new CheckItem(
                "background",
                "本机后台运行",
                background,
                background ? "划掉任务卡后按各机器人设置运行" : "划掉任务卡后停止，按 Home 不停止",
                "",
                ACTION_NONE,
                20
        ));

        boolean allowed = false;
        try { allowed = !ctx.getSystemService(ActivityManager.class).isBackgroundRestricted(); }
        catch (RuntimeException ignored) {}
        items.add(new CheckItem(
                "background_restriction",
                "系统后台限制",
                allowed,
                allowed ? "系统未报告后台限制，实际运行仍受省电策略影响" : "系统限制后台活动或状态未知",
                "查看设置",
                ACTION_APP_DETAILS,
                15
        ));

        // 4. 高优通知通道与掉线提醒权限（权重 15）
        boolean notifyOk = false;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                notifyOk = nm.areNotificationsEnabled();
                if (notifyOk && Build.VERSION.SDK_INT >= 26) {
                    NotificationChannel service = nm.getNotificationChannel("whale-container");
                    if (service != null && service.getImportance() == NotificationManager.IMPORTANCE_NONE) notifyOk = false;
                    NotificationChannel ch = nm.getNotificationChannel("whale-qq-alert");
                    if (ch != null && ch.getImportance() == NotificationManager.IMPORTANCE_NONE) {
                        notifyOk = false;
                    }
                }
            }
        } catch (Throwable ignored) {}
        items.add(new CheckItem(
                "notify",
                "前台保活与掉线高优通知",
                notifyOk,
                notifyOk ? "系统允许显示服务通知和掉线提醒" : "通知受限，可能看不到前台服务或掉线提醒",
                "去开启",
                ACTION_NOTIFICATION,
                15
        ));

        // 5. 网络出口与代理劫持健康（权重 15）
        NetworkRiskLogic.Report net = NetworkRiskDetector.inspect(ctx);
        boolean netOk = !net.isWarn();
        items.add(new CheckItem(
                "network",
                "网络出口直连健康度",
                netOk,
                net.summary,
                net.proxyHijack ? "看绕行规则" : "去检查",
                net.proxyHijack ? ACTION_BYPASS_PROXY : ACTION_NONE,
                15
        ));

        boolean containerUp = ContainerService.isRunning();
        items.add(new CheckItem(
                "container",
                "容器运行状态",
                containerUp,
                containerUp ? "容器正在运行，不代表各平台已登录" : "容器未运行",
                "",
                ACTION_NONE,
                10
        ));

        int score = 0;
        int passed = 0;
        for (CheckItem item : items) {
            if (item.ok) {
                score += item.weight;
                passed++;
            }
        }
        String badge = score >= 90 ? "优秀" : (score >= 70 ? "良好" : (score >= 45 ? "一般" : "高风险"));
        return new Summary(score, passed, items.size(), badge, net, items);
    }

    /** 根据检查项执行系统设置跳转或一键修复。 */
    public static void executeFix(Activity activity, CheckItem item, Runnable onFixed) {
        if (activity == null || item == null) return;
        switch (item.action) {
            case ACTION_BATTERY_WHITELIST:
                try {
                    Intent i = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                    activity.startActivity(i);
                } catch (Throwable ignored) {
                    openAppDetails(activity);
                }
                break;
            case ACTION_NOTIFICATION:
                try {
                    Intent i = new Intent();
                    if (Build.VERSION.SDK_INT >= 26) {
                        i.setAction(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                        i.putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName());
                    } else {
                        i.setAction(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                        i.setData(Uri.parse("package:" + activity.getPackageName()));
                    }
                    activity.startActivity(i);
                } catch (Throwable ignored) {
                    openAppDetails(activity);
                }
                break;
            case ACTION_APP_DETAILS:
                openAppDetails(activity);
                break;
            default:
                break;
        }
    }

    private static void openAppDetails(Activity activity) {
        try {
            Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            i.setData(Uri.parse("package:" + activity.getPackageName()));
            activity.startActivity(i);
        } catch (Throwable ignored) {}
    }
}
