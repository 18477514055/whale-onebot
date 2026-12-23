package com.whaleonebot;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;

/** Upgrade cleanup only. Do not create or reschedule legacy wakeups. */
final class Watchdog {
    private Watchdog() {}
    static void cancel(Context context) {
        try {
            PendingIntent old = PendingIntent.getBroadcast(context, 0x57,
                    new Intent(context, WatchdogReceiver.class).setAction("com.whaleonebot.WATCHDOG_TICK"),
                    PendingIntent.FLAG_NO_CREATE | PendingIntent.FLAG_IMMUTABLE);
            if (old != null) {
                context.getSystemService(AlarmManager.class).cancel(old);
                old.cancel();
            }
        } catch (RuntimeException ignored) { /* The receiver is no longer registered. */ }
    }
}
