package com.whaleonebot;

import android.content.Context;
import org.json.JSONArray;
import org.json.JSONObject;

/** A saved Bilibili session is reusable only for an enabled account. Never initiate QQ login. */
final class SavedBindingStartup {
    private SavedBindingStartup() {}

    static void onStart(Context c, String id) {
        try {
            JSONObject bot = BindingControl.find(BindingControl.bots(c.getFilesDir()), id);
            if (!bot.optBoolean("enabled", true)) return;
            JSONArray rows = bot.getJSONArray("bindings");
            for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.getJSONObject(i);
                if (!row.optBoolean("enabled", true) || !BiliProtocolControl.owned(row)) continue;
                String slot = row.getString("id");
                BackgroundPolicy.allowBinding(c, id, slot);
                if (BiliProtocolControl.hasSaved(c, id, slot)) BiliProtocolControl.start(c, id, slot, row.optString("peerId"));
            }
        } catch (Exception ignored) { /* Incomplete registry: no fallback account. */ }
    }

    static void onReady(ContainerService service) throws Exception {
        JSONArray bots = BindingControl.bots(service.getFilesDir());
        String primary = BackgroundPolicy.primary(bots);
        for (int i = 0; i < bots.length(); i++) {
            if (!service.canResumeWorkers()) return;
            try {
                JSONObject bot = bots.getJSONObject(i);
                if (!BackgroundPolicy.eligible(service, bot)) continue;
                String id = bot.getString("id");
                if (!primary.equals(id) && BackgroundPolicy.prefs(service).getBoolean("extra." + id, false)) {
                    service.restoreExtra(id, bot.optString("coreInstanceId"));
                }
                resumeBili(service, bot, id);
            } catch (Exception ignored) { /* One unavailable instance must not block the others. */ }
        }
    }

    private static void resumeBili(ContainerService service, JSONObject bot, String id) throws Exception {
        JSONArray rows = bot.getJSONArray("bindings");
        java.util.Set<String> selected = new java.util.HashSet<>();
        boolean canRunTogether = true;
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.getJSONObject(i);
            String slot = row.getString("id");
            if (BiliProtocolControl.owned(row) && BackgroundPolicy.mayResume(service,bot,row)
                    && BiliProtocolControl.hasSaved(service,id,slot)) selected.add(slot);
            else if (!BindingControl.implicitQQ(row)) canRunTogether = false;
        }
        if (selected.isEmpty() || !service.canResumeWorkers()) return;
        boolean managed = InstalledRuntimeHost.core(service.getFilesDir(), id) != null;
        String ticket = managed ? InstalledRuntimeHost.requestPlatform(service.getFilesDir(),id,"bilibili") : null;
        if (managed && ticket == null) return;
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.getJSONObject(i);
            String slot = row.getString("id");
            if (!"bilibili".equals(row.optString("platform"))) continue;
            if (!service.canResumeWorkers()) return;
            if (!selected.contains(slot) || !BackgroundPolicy.mayResume(service,bot,row)) {
                if (managed) InstalledRuntimeHost.stopBinding(id,slot);
                canRunTogether = false;
                continue;
            }
            BiliProtocolControl.start(service,id,slot,row.optString("peerId"));
        }
        // Stay inside the existing service; a late callback must not start a stopped service.
        if (!service.canResumeWorkers() || BackgroundPolicy.wasStopped(service,"bound." + id)) return;
        if (managed) InstalledRuntimeHost.reconcile(service,id,ticket,"bilibili",null);
        else if (canRunTogether) {
            String pending = BindingControl.queue(id);
            if (pending != null) new Thread(() -> BindingControl.launch(service,id,pending), "saved-binding").start();
        }
    }
}
