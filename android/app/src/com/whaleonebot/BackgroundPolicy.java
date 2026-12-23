package com.whaleonebot;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import org.json.JSONArray;
import org.json.JSONObject;

/** Local device preferences are deliberately separate from synchronized bot definitions. */
public final class BackgroundPolicy {
    private BackgroundPolicy() {}
    private static volatile SharedPreferences local;
    private static final String DEVICE = "background.device";
    private static final String BOOT = "background.boot";
    private static final String READY = "background.ready";
    private static final String STOP = "background.stopped";
    private static final String HIDE = "background.hideTask";

    static synchronized SharedPreferences prefs(Context c) {
        if (local == null) local = c.getSharedPreferences("whale", Context.MODE_PRIVATE);
        return local;
    }

    public static synchronized boolean enabled(Context c) {
        SharedPreferences sp = prefs(c);
        if (!sp.contains(DEVICE)) {
            // Older builds stored this both in the local switch and the health profile.
            boolean old = sp.getBoolean("watchdogEnabled", true)
                    && com.whaleonebot.ui.KeepAliveProfile.fromJson(
                            ContainerService.readHealthConfigRaw(c.getFilesDir())).effectiveWatchdogEnabled();
            sp.edit().putBoolean(DEVICE, old).apply();
        }
        return sp.getBoolean(DEVICE, true);
    }
    public static synchronized void setEnabled(Context c, boolean on) {
        prefs(c).edit().putBoolean(DEVICE, on).apply();
    }
    public static boolean botEnabled(Context c, String id) {
        return prefs(c).getBoolean("background.bot." + id, true);
    }
    public static void setBotEnabled(Context c, String id, boolean on) {
        prefs(c).edit().putBoolean("background.bot." + id, on).apply();
    }
    public static boolean bootEnabled(Context c) { return prefs(c).getBoolean(BOOT, false); }
    public static boolean setBootEnabled(Context c, boolean on) {
        // The device flag is the opt-in. Never create a partial rootfs for a preference.
        // Only a previous explicit veto in an existing health profile needs reconciliation.
        if (on) {
            com.whaleonebot.ui.KeepAliveProfile profile = ContainerService.readKeepAliveProfile(c.getFilesDir());
            if (!profile.autoStartOnBoot && !ContainerService.saveKeepAliveProfile(c, c.getFilesDir(),
                    profile.withAutoStartOnBoot(true), "本机开机恢复设置变更")) return false;
        }
        prefs(c).edit().putBoolean(BOOT, on).apply();
        return true;
    }
    public static boolean hidden(Context c) { return prefs(c).getBoolean(HIDE, false); }

    // Do not unhide auxiliary share/authorization tasks or change the service lifecycle.
    public static boolean setHidden(Context c, boolean hide) {
        try {
            boolean applied = false;
            for (ActivityManager.AppTask task : c.getSystemService(ActivityManager.class).getAppTasks()) {
                android.content.Intent base = task.getTaskInfo().baseIntent;
                if (base == null || base.getComponent() == null ||
                        !MainActivity.class.getName().equals(base.getComponent().getClassName())) continue;
                task.setExcludeFromRecents(hide);
                applied = true;
            }
            if (applied && hidden(c) != hide) prefs(c).edit().putBoolean(HIDE, hide).apply();
            return applied;
        } catch (RuntimeException e) { return false; }
    }

    static void stop(Context c) { prefs(c).edit().putBoolean(STOP, true).remove(READY).apply(); }
    static void userStart(Context c) { prefs(c).edit().remove(STOP).apply(); }
    static boolean stopped(Context c) { return prefs(c).getBoolean(STOP, false); }
    static void ready(Context c) { prefs(c).edit().putLong(READY, System.currentTimeMillis()).apply(); }
    static void clearReady(Context c) { prefs(c).edit().remove(READY).apply(); }

    // Android 13's active-apps Stop gives no callback. Do not interpret it as a crash.
    static boolean userExit(Context c) {
        if (Build.VERSION.SDK_INT < 30) return false;
        long since = prefs(c).getLong(READY, 0L);
        if (since <= 0) return false;
        for (ApplicationExitInfo exit : c.getSystemService(ActivityManager.class)
                .getHistoricalProcessExitReasons(null, 0, 8)) {
            if (!c.getPackageName().equals(exit.getProcessName())) continue;
            return exit.getTimestamp() >= since && exit.getReason() == ApplicationExitInfo.REASON_USER_REQUESTED;
        }
        return false;
    }

    static boolean canRecover(Context c, boolean boot) {
        try {
            if (stopped(c) || !enabled(c) || prefs(c).getLong(READY, 0L) <= 0
                    || (boot && !bootEnabled(c)) || userExit(c)
                    || c.getSystemService(ActivityManager.class).isBackgroundRestricted()) return false;
            com.whaleonebot.ui.KeepAliveProfile profile = ContainerService.readKeepAliveProfile(c.getFilesDir());
            if (profile.isOff() || (boot && !profile.effectiveAutoStartOnBoot())) return false;
            JSONArray bots = BindingControl.bots(c.getFilesDir());
            for (int i = 0; i < bots.length(); i++) if (eligible(c, bots.getJSONObject(i))) return true;
        } catch (Exception ignored) { /* Missing registry or system state: wait for a manual start. */ }
        return false;
    }

    static boolean eligible(Context c, JSONObject bot) {
        String id = bot.optString("id");
        return !id.isEmpty() && bot.optBoolean("enabled", true) && "builtin".equals(bot.optString("runtimeKind"))
                && enabled(c) && botEnabled(c, id);
    }
    static String primary(JSONArray bots) throws Exception {
        // Read local data even when the UI is displaying a remote snapshot.
        JSONObject first = null;
        for (int i = 0; i < bots.length(); i++) {
            JSONObject b = bots.getJSONObject(i);
            if (b.optBoolean("enabled", true) && (first == null || b.optLong("createdAt") < first.optLong("createdAt"))) first = b;
        }
        return first == null ? "" : first.getString("id");
    }
    static boolean primaryAllowed(Context c) {
        try {
            JSONArray bots = BindingControl.bots(c.getFilesDir());
            return eligible(c, BindingControl.find(bots, primary(bots)));
        } catch (Exception ignored) { return false; }
    }
    static String agentKey(Context c) {
        try { return "agent." + primary(BindingControl.bots(c.getFilesDir())); }
        catch (Exception ignored) { return "agent."; }
    }

    // Explicit stops survive process death. A stopped binding must not disable another platform.
    static void setStopped(String key, boolean stopped) {
        SharedPreferences sp = local;
        if (sp != null) sp.edit().putBoolean("stopped." + key, stopped).apply();
    }
    static boolean wasStopped(Context c, String key) { return prefs(c).getBoolean("stopped." + key, false); }
    static void forgetExtra(String id) {
        SharedPreferences sp = local;
        if (sp != null) sp.edit().remove("extra." + id).apply();
    }
    static void allowBinding(Context c, String id, String slot) {
        prefs(c).edit().remove("stopped.bound." + id).remove("stopped.bili." + id + "." + slot).apply();
    }
    static boolean mayResume(Context c, JSONObject bot, JSONObject row) {
        String id = bot.optString("id"), slot = row.optString("id");
        if (!eligible(c, bot) || stopped(c) || !row.optBoolean("enabled", true)
                || wasStopped(c, "bound." + id) || wasStopped(c, "bili." + id + "." + slot)) return false;
        return !bot.has("activePlatforms") || active(bot, row.optString("platform"));
    }
    static boolean active(JSONObject bot, String platform) {
        JSONArray platforms = bot.optJSONArray(bot.has("activePlatforms") ? "activePlatforms" : "platforms");
        if (platforms != null) for (int i = 0; i < platforms.length(); i++)
            if (platform.equals(platforms.optString(i))) return true;
        return false;
    }
}
