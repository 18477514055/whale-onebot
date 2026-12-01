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
            // ★ D291 自愈总开关闭环：总开关关闭期间闹钟不自动拉活容器与 QQ
            if (!ContainerService.readHealthConfigSelfHeal(context.getFilesDir(), false)) {
                Log.i(TAG, "watchdog: 自愈总开关=关，本次不自动拉活（按裁定保持观测态）");
                return;
            }
            // ── C2 熔断（2026-11-29 裁定）：闹钟每 3 分钟一次，如果系统一直在杀我们，
            //    就会变成"杀一次→拉起一次→QQ 重登一次"的高频登录泵。所以按天计数，
            //    超过配置的 watchdogFusePerDay（默认 5）就**不再拉起**，只留日志等人工处理。
            int fuseLimit = ContainerService.readHealthConfigWatchdogFuse(context.getFilesDir(), FUSE_PER_DAY);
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
                return;
            }
            Log.i(TAG, "watchdog: 容器服务没在跑，重新拉起（当日第 " + count + " 次）");
            // C1：闹钟拉起的要自动恢复 QQ —— 由 ContainerService 按来源判断。
            ContainerService.start(context, "watchdog");
        } catch (Throwable t) {
            Log.e(TAG, "watchdog: 拉起失败", t);
        }
    }
}
