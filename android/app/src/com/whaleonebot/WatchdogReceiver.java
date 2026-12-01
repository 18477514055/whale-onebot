package com.whaleonebot;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * 看门狗闹钟的接收者：进程被杀后由系统唤醒，把容器服务重新拉起来。
 *
 * <p>见 {@link Watchdog} 的注释：这是补偿层，掩盖的根因是「厂商省电无视白名单杀进程」，
 * 删除条件是「白名单后连续 30 天不再被杀」。
 */
public class WatchdogReceiver extends BroadcastReceiver {
    private static final String TAG = "WhaleOneBot";
    private static final String PREF = "whale_watchdog_fuse";
    private static final String KEY_DAY = "day";
    private static final String KEY_COUNT = "count";
    /** 2026-11-29 裁定（C2）：当日被闹钟拉活超过这个次数就停手并强告警。 */
    static final int FUSE_PER_DAY = 5;

    @Override public void onReceive(Context context, Intent intent) {
        // 用户在设置里关掉了就什么都不做（也不重排）。
        if (!Watchdog.isEnabled(context)) return;
        // 先把下一次排上：即使下面拉起失败，闹钟也不能断。
        Watchdog.schedule(context);
        try {
            // ★ 2026-11-29：用户主动点过「关闭 QQ」⇒ 闹钟不许把容器/机器人拉回来（否则"关了又自己回来"）。
            if (ContainerService.isQqStoppedByUser()) {
                Log.i(TAG, "watchdog: 用户已主动关闭 QQ，本次不拉起（等他点「打开 QQ」）");
                return;
            }
            if (ContainerService.isRunning()) return;
            // ★ 2026-12-01 三档全局保活模式闭环：关闭模式或精准调配关闭闹钟拉活时直接停手
            com.whaleonebot.ui.KeepAliveProfile prof = ContainerService.readKeepAliveProfile(context.getFilesDir());
            if (!prof.effectiveWatchdogEnabled()) {
                Log.i(TAG, "watchdog: 保活模式=" + prof.mode + " 且闹钟拉活已停用，本次不自动拉起");
                return;
            }
            // ── C2 熔断：按天计数，超过配置的 watchdogFusePerDay（默认 5）停止拉活并弹高优告警
            int fuseLimit = prof.watchdogFusePerDay;
            int day = Integer.parseInt(new java.text.SimpleDateFormat("yyyyMMdd", java.util.Locale.US)
                    .format(new java.util.Date()));
            android.content.SharedPreferences sp = context.getSharedPreferences(PREF, 0);
            int savedDay = sp.getInt(KEY_DAY, 0);
            int count = savedDay == day ? sp.getInt(KEY_COUNT, 0) : 0;
            count++;
            sp.edit().putInt(KEY_DAY, day).putInt(KEY_COUNT, count).apply();
            if (count > fuseLimit) {
                Log.w(TAG, "watchdog: 当日拉活已 " + count + " 次，超过熔断阈值 " + fuseLimit
                        + "，本次不再拉起（避免变成高频重登泵，请人工检查）");
                if (count == fuseLimit + 1) {
                    try {
                        org.json.JSONObject r = new org.json.JSONObject().put("id", "watchdogFuse").put("threshold", fuseLimit).put("actual", count);
                        org.json.JSONObject sn = new org.json.JSONObject().put("phase", "watchdog-fuse").put("count", count).put("limit", fuseLimit);
                        HealthEventWriter.write(context.getFilesDir(), "decision", "WATCHDOG_FUSE_TRIPPED", r, sn,
                                "observed", "", "", "",
                                "系统保活闹钟当日拉活已达 " + count + "/" + fuseLimit + " 次触发熔断，停止自动拉起");
                    } catch (Throwable ignored) {}
                    ContainerService.postOfflineNotification(context,
                            "系统保活闹钟已触发今日熔断",
                            "今日已被系统杀后台并拉活 " + fuseLimit + " 次，已停止自动拉起，请检查省电白名单。",
                            "");
                }
                return;
            }
            Log.i(TAG, "watchdog: 容器服务没在跑，按有限模式拉起 App 与容器（当日第 " + count + "/" + fuseLimit + " 次）");
            ContainerService.start(context, "watchdog");
        } catch (Throwable t) {
            Log.e(TAG, "watchdog: 拉起失败", t);
        }
    }
}
