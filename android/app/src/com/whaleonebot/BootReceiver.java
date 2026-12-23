package com.whaleonebot;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Only a user-selected, previously active service is eligible for restoration. */
public class BootReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        // Android 15 restricts dataSync starts at boot. Never substitute alarms or jobs.
        if (android.os.Build.VERSION.SDK_INT >= 35 || !BackgroundPolicy.canRecover(context, true)) return;
        try {
            ContainerService.start(context, "boot");
        } catch (IllegalStateException | SecurityException e) {
            android.util.Log.i("WhaleOneBot", "Boot restore unavailable; waiting for manual start");
        }
    }
}
