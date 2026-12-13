package com.whaleonebot.ui;

import java.net.URI;
import java.util.ArrayList;
import java.util.List;

/** Pure config transformations shared by the deployment steps. Never replace unreadable data. */
final class WizardConfig {
    private WizardConfig() {}

    static Object read(String raw) {
        if (raw == null || raw.trim().isEmpty()) throw new IllegalArgumentException();
        Object doc = BotConfigJson.parse(raw);
        if (BotConfigJson.asObject(doc) == null) throw new IllegalArgumentException();
        return doc;
    }

    static boolean validEndpoint(String url) {
        try {
            URI uri = URI.create(url);
            return ("https".equalsIgnoreCase(uri.getScheme()) || "http".equalsIgnoreCase(uri.getScheme()))
                    && uri.getHost() != null && uri.getUserInfo() == null && uri.getPort() != 0
                    && uri.getPort() <= 65535 && uri.getQuery() == null && uri.getFragment() == null;
        } catch (IllegalArgumentException e) { return false; }
    }

    static void mirrorPreset(Object doc) {
        for (String key : new String[]{"runtime", "moodEngine"}) {
            Object value = BotConfigJson.get(doc, key);
            if (value != BotConfigJson.MISSING) BotConfigJson.set(doc, "core." + key, BotConfigJson.deepCopy(value));
        }
    }

    static boolean allowed(Object doc, String id) {
        List<Object> groups = BotConfigJson.asArray(BotConfigJson.get(doc, "allow.groups"));
        if (groups != null) for (Object existing : groups) if (id.equals(String.valueOf(existing))) return true;
        return false;
    }

    static Object enableGroups(Object doc, List<String> ids, int percent) {
        Object old = BotConfigJson.get(doc, "allow.groups");
        List<Object> groups = BotConfigJson.asArray(old);
        if (old != BotConfigJson.MISSING && groups == null) throw new IllegalArgumentException();
        if (groups == null) BotConfigJson.set(doc, "allow.groups", groups = new ArrayList<>());
        for (String id : ids) if (!allowed(doc, id)) groups.add(id);
        for (String key : new String[]{"store.contextSliderPos", "store.randomPercent", "groupDefaults.replySliderPos", "groupDefaults.randomPercent"})
            BotConfigJson.set(doc, key, new BotConfigJson.Num(String.valueOf(percent)));
        for (String prefix : new String[]{"runtime.", "core.runtime."}) {
            BotConfigJson.set(doc, prefix + "mode", "active");
            BotConfigJson.set(doc, prefix + "paused", false);
        }
        BotConfigJson.set(doc, "onebot.enabled", true);
        return doc;
    }

    static String testPath(String id) {
        if (!id.matches("[1-9][0-9]{4,14}")) throw new IllegalArgumentException();
        return "/api/chats/group_" + id + "/test-send";
    }
}
