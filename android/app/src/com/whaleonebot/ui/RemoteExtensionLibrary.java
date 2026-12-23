package com.whaleonebot.ui;

import android.content.Context;
import org.json.JSONArray;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Map;

/** Remote selections are references to shipped entries, never arbitrary payloads or bot grants. */
final class RemoteExtensionLibrary {
    private final JSONArray catalog = new JSONArray(), items = new JSONArray();
    private final Map<String, JSONObject> sources = new HashMap<>(), entries = new HashMap<>(), saved = new HashMap<>();
    private final String revision;

    private static String sha(String text) throws Exception {
        StringBuilder hex = new StringBuilder();
        for (byte b : MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8)))
            hex.append(Integer.toHexString(256 + (b & 255)).substring(1));
        return hex.toString();
    }

    private static String endpointHash(JSONObject p) throws Exception {
        // Match the desktop JSON.stringify({transport,url}); both fields are validated ASCII.
        return sha("{\"transport\":\"" + p.getString("transport") + "\",\"url\":\"" + p.getString("url") + "\"}");
    }

    private static String skillHash(String md, String meta) throws Exception {
        return sha("SKILL.md:" + md + (meta == null ? "" : "\nskill.json:" + meta));
    }

    private static JSONObject key(String kind, String id) throws Exception {
        return new JSONObject().put("kind", kind).put("id", id);
    }

    private static JSONObject describe(String kind, JSONObject row) throws Exception {
        String id = row.getString("id");
        JSONObject out = key(kind,id).put("title", row.optString("title", row.optString("name",id)))
                .put("description", row.optString("description", ""));
        if ("plugins".equals(kind)) {
            Object pin = BotConfigJson.parse(row.toString());
            if (!PluginPins.eligible(pin,false)) return out.put("blocked",PluginPins.reason(pin));
            return out.put("version",row.getString("version")).put("sha256",PluginPins.payload(pin,false).get("sha256"));
        }
        if ("skills".equals(kind)) {
            JSONObject files = row.getJSONObject("files");
            return out.put("version",row.getString("version")).put("sha256",skillHash(
                    files.getJSONObject("SKILL.md").getString("sha256"),files.getJSONObject("skill.json").getString("sha256")));
        }
        try {
            JSONObject p = McpTemplate.curated(row), config = row.getJSONObject("config");
            McpTemplate.name(row.getString("title"));
            String url = p.getString("url");
            if (!url.equals(config.getString("url")) || !url.matches("https://[^/]+/mcp/?")
                    || "example.com".equals(java.net.URI.create(url).getHost())) throw new IllegalArgumentException();
            if (config.has("headers")) {
                JSONObject headers = config.getJSONObject("headers");
                java.util.Iterator<String> keys = headers.keys();
                while (keys.hasNext()) if (!"".equals(headers.get(keys.next()))) throw new IllegalArgumentException();
            }
            return out.put("transport",p.get("transport")).put("url",url).put("sha256",endpointHash(p))
                    .put("timeoutMs",p.get("timeoutMs")).put("maxCallsPerMinute",p.get("maxCallsPerMinute"));
        } catch (Exception invalid) {
            return out.put("blocked","请在手机本机核对服务地址、凭据或进程配置");
        }
    }

    private static JSONObject selection(String kind, JSONObject row) throws Exception {
        JSONObject out = key(kind,row.getString("id")), p = row.getJSONObject("payload");
        if ("mcp".equals(kind)) return out.put("sha256",endpointHash(p)).put("timeoutMs",p.get("timeoutMs"))
                .put("maxCallsPerMinute",p.get("maxCallsPerMinute"));
        if ("skills".equals(kind) && p.has("files")) {
            JSONObject files = p.getJSONObject("files");
            String meta = files.optString("skill.json",null);
            return out.put("version",meta == null ? "1.0.0" : new JSONObject(meta).optString("version","1.0.0"))
                    .put("sha256",skillHash(sha(files.getString("SKILL.md")),meta == null ? null : sha(meta)));
        }
        // Older remote clients wrote unusable partial pins. Allow removal, never present them as current.
        if (!"plugins".equals(kind) || !PluginPins.validSaved(BotConfigJson.parse(row.toString())))
            return out.put("blocked","请移出旧条目并重新核对");
        return out.put("version",p.get("version")).put("sha256",p.get("sha256"));
    }

    private RemoteExtensionLibrary(Context ctx) throws Exception {
        JSONArray stamps = new JSONArray();
        for (String kind : new String[]{"plugins","mcp","skills"}) {
            JSONArray rows = ExtensionLibrary.catalog(ctx,kind).getJSONArray("mcp".equals(kind) ? "servers" : kind);
            for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.getJSONObject(i), entry = describe(kind,row);
                String k = kind + "/" + row.getString("id");
                if (sources.put(k,row) != null) throw new IllegalArgumentException();
                entries.put(k,entry);
                catalog.put(entry);
            }
            for (JSONObject row : ExtensionLibrary.list(ctx,kind)) {
                saved.put(kind + "/" + row.getString("id"),row);
                stamps.put(row.getString("digest"));
                items.put(selection(kind,row));
            }
        }
        revision = sha(new JSONArray().put(catalog).put(items).put(stamps).toString());
    }

    private String response() throws Exception {
        return new JSONObject().put("ok",true).put("peerId","android").put("supportsApply",false)
                .put("revision",revision).put("catalog",catalog).put("items",items).toString();
    }

    private static String error(String message) throws Exception {
        return new JSONObject().put("ok",false).put("supportsApply",false).put("error",message).toString();
    }

    static String dispatch(Context ctx, String method, JSONObject p, String permission) throws Exception {
        boolean read = "extensionLibrary.get".equals(method);
        if (!"full".equals(permission)) return error("访问扩展库需要完整控制权限");
        if (!read && !"extensionLibrary.change".equals(method)) return error("不支持的操作");
        if (!read && "apply".equals(p.opt("op"))) return error("安卓不支持远端选用，请在手机本机核对机器人并确认安装");
        // Serialize revision check + write with local UI changes, including edits in other kinds.
        synchronized (ExtensionLibrary.class) {
            try {
                RemoteExtensionLibrary current = new RemoteExtensionLibrary(ctx);
                if (read) return current.response();
                if (!current.revision.equals(p.opt("revision"))) return error("扩展库有变化，请刷新再确认");
                current.change(ctx,p);
                return new RemoteExtensionLibrary(ctx).response();
            } catch (Exception invalid) {
                return error("扩展库不可用或参数校验失败，请在手机上核对并刷新");
            }
        }
    }

    private void change(Context ctx, JSONObject p) throws Exception {
        String op = (String)p.get("op"), kind = (String)p.get("kind"), id = (String)p.get("id"), k = kind + "/" + id;
        boolean add = "add".equals(op), remove = "remove".equals(op), mcp = "mcp".equals(kind);
        if (!Boolean.TRUE.equals(p.opt("confirm")) || (!add && !remove && !(mcp && "configure".equals(op)))
                || !kind.matches("plugins|skills|mcp") || !id.matches("[a-zA-Z0-9][a-zA-Z0-9_-]{0,70}")
                || p.length() != (mcp && !remove ? 7 : 5) || add == saved.containsKey(k)) throw new IllegalArgumentException();
        JSONObject old = saved.get(k), entry = entries.get(k), row = sources.get(k);
        String expected = add ? "" : old.getString("digest");
        if (remove) { ExtensionLibrary.remove(ctx,kind,id,expected); return; }
        if (entry == null || entry.has("blocked")) throw new IllegalArgumentException();
        if (mcp) {
            if (!add && !endpointHash(old.getJSONObject("payload")).equals(entry.getString("sha256"))) throw new IllegalArgumentException();
            JSONObject payload = McpTemplate.payload(entry.getString("url"),entry.getString("transport"),p.get("timeoutMs"),p.get("maxCallsPerMinute"));
            ExtensionLibrary.put(ctx,kind,id,add ? entry.getString("title") : old.getString("name"),
                    add ? "内置目录收录" : old.getString("description"),payload,expected);
        } else if ("plugins".equals(kind)) {
            PluginLibraryScreen.collect(ctx,BotConfigJson.parse(row.toString()),false,expected);
        } else {
            SkillLibraryEntry skill = SkillLibraryEntry.catalog(row,name -> ctx.getAssets().open("extension-catalog/packs/" + name));
            ExtensionLibrary.put(ctx,kind,id,skill.name,skill.description,skill.payload(),expected);
        }
    }
}
