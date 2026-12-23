package com.whaleonebot;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Retain the original component name only to cancel pre-upgrade pending intents. */
public final class WatchdogReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) { Watchdog.cancel(context); }
}
