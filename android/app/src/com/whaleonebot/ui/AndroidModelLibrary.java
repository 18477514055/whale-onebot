package com.whaleonebot.ui;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

/**
 * [layer: shell-android] 手机端对等模型库存储与全量 RPC 引擎（与桌面 model-library.mjs Schema 100% 对齐）。
 *
 * <p>持久化路径：{@code files/model-library.json}，密钥集中存放在本地 {@code vault} 节点中，
 * 对外 {@code modelLibrary.get} 仅返回 {@code hasApiKey} 布尔标记，绝不打印密钥到日志。
 */
public final class AndroidModelLibrary {

    private static final Object LOCK = new Object();

    private AndroidModelLibrary() {}

    private static File storeFile(Context ctx) {
        return new File(ctx.getFilesDir(), "model-library.json");
    }

    private static JSONObject loadRaw(Context ctx) {
        synchronized (LOCK) {
            File f = storeFile(ctx);
            if (f.isFile() && f.length() > 0 && f.length() < 4 * 1024 * 1024) {
                try {
                    String s = new String(java.nio.file.Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
                    JSONObject obj = new JSONObject(s);
                    if (obj.optJSONArray("channels") == null) obj.put("channels", new JSONArray());
                    if (obj.optJSONObject("vault") == null) obj.put("vault", new JSONObject());
                    if (obj.optJSONObject("preferences") == null) obj.put("preferences", defaultPreferences());
                    return obj;
                } catch (Throwable ignored) {}
            }
            JSONObject fresh = new JSONObject();
            try {
                fresh.put("schemaVersion", 1);
                fresh.put("updatedAt", System.currentTimeMillis());
                fresh.put("preferences", defaultPreferences());
                fresh.put("channels", new JSONArray());
                fresh.put("vault", new JSONObject());
            } catch (Throwable ignored) {}
            return fresh;
        }
    }

    private static JSONObject defaultPreferences() throws Exception {
        return new JSONObject()
                .put("hfMirror", "https://hf-mirror.com")
                .put("modelScopeEnabled", true)
                .put("proxyUrl", "");
    }

    private static void saveRaw(Context ctx, JSONObject doc) throws Exception {
        synchronized (LOCK) {
            doc.put("schemaVersion", 1);
            doc.put("updatedAt", System.currentTimeMillis());
            File f = storeFile(ctx);
            File parent = f.getParentFile();
            if (parent != null && !parent.isDirectory()) parent.mkdirs();
            File tmp = new File(parent, f.getName() + ".tmp");
            java.nio.file.Files.write(tmp.toPath(), doc.toString(2).getBytes(StandardCharsets.UTF_8));
            if (!tmp.renameTo(f)) {
                java.nio.file.Files.write(f.toPath(), doc.toString(2).getBytes(StandardCharsets.UTF_8));
                tmp.delete();
            }
        }
    }

    private static String normalizeBaseUrl(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    private static String classifyModelId(String id) {
        String s = id == null ? "" : id.toLowerCase(Locale.ROOT);
        if (s.contains("rerank")) return "rerank";
        if (s.contains("embed") || s.contains("bge-m3") || s.contains("bge-small") || s.contains("bge-large") || s.contains("text-embedding")) return "embedding";
        if (s.contains("wanx") || s.contains("seedance") || s.contains("veo") || s.contains("sora") || s.contains("kling") || s.contains("video")) return "video";
        if (s.contains("flux") || s.contains("dall-e") || s.contains("sdxl") || s.contains("stable-diffusion") || s.contains("kolors") || s.contains("imagen") || s.contains("cogview") || s.contains("image")) return "image";
        if (s.contains("tts") || s.contains("cosyvoice") || s.contains("fish-speech") || s.contains("speech")) return "tts";
        if (s.contains("whisper") || s.contains("sensevoice") || s.contains("paraformer") || s.contains("asr")) return "asr";
        return "chat";
    }

    private static JSONObject sanitizeChannel(JSONObject ch, JSONObject vault) throws Exception {
        JSONObject out = new JSONObject(ch.toString());
        String id = out.optString("id", "");
        String key = vault != null ? vault.optString(id, "") : "";
        out.remove("apiKey");
        out.put("hasApiKey", !key.trim().isEmpty());
        return out;
    }

    private static JSONObject getLibraryView(Context ctx) throws Exception {
        JSONObject raw = loadRaw(ctx);
        JSONObject vault = raw.optJSONObject("vault");
        JSONArray chs = raw.optJSONArray("channels");
        JSONArray safeChs = new JSONArray();
        if (chs != null) {
            for (int i = 0; i < chs.length(); i++) {
                JSONObject item = chs.optJSONObject(i);
                if (item != null) safeChs.put(sanitizeChannel(item, vault));
            }
        }
        return new JSONObject()
                .put("schemaVersion", raw.optInt("schemaVersion", 1))
                .put("updatedAt", raw.optLong("updatedAt", System.currentTimeMillis()))
                .put("preferences", raw.optJSONObject("preferences") != null ? raw.optJSONObject("preferences") : defaultPreferences())
                .put("channels", safeChs);
    }

    public static String dispatch(Context ctx, String method, JSONObject p) throws Exception {
        if (p == null) p = new JSONObject();
        switch (method) {
            case "modelLibrary.get":
                return getLibraryView(ctx).toString();

            case "modelLibrary.preferences": {
                JSONObject raw = loadRaw(ctx);
                JSONObject pref = raw.optJSONObject("preferences");
                if (pref == null) pref = defaultPreferences();
                if (p.has("hfMirror")) pref.put("hfMirror", p.optString("hfMirror", ""));
                if (p.has("modelScopeEnabled")) pref.put("modelScopeEnabled", p.optBoolean("modelScopeEnabled", true));
                if (p.has("proxyUrl")) pref.put("proxyUrl", p.optString("proxyUrl", ""));
                raw.put("preferences", pref);
                saveRaw(ctx, raw);
                return new JSONObject().put("preferences", pref).toString();
            }

            case "modelLibrary.upsertChannel":
                return upsertChannel(ctx, p).toString();

            case "modelLibrary.deleteChannel": {
                String id = p.optString("id", p.optString("channelId", "")).trim();
                JSONObject raw = loadRaw(ctx);
                JSONArray chs = raw.optJSONArray("channels");
                JSONArray next = new JSONArray();
                boolean removed = false;
                if (chs != null) {
                    for (int i = 0; i < chs.length(); i++) {
                        JSONObject item = chs.optJSONObject(i);
                        if (item != null && id.equals(item.optString("id", ""))) {
                            removed = true;
                        } else if (item != null) {
                            next.put(item);
                        }
                    }
                }
                raw.put("channels", next);
                if (raw.optJSONObject("vault") != null) raw.optJSONObject("vault").remove(id);
                saveRaw(ctx, raw);
                return new JSONObject().put("removed", removed).put("id", id).toString();
            }

            case "modelLibrary.probeLocal":
                return new JSONObject().put("found", new JSONArray()).put("note", "手机端不扫描桌面本地 Ollama/LM Studio 服务").toString();

            case "modelLibrary.fetchModels":
                return fetchModels(ctx, p).toString();

            case "modelLibrary.testModel":
                return testModel(ctx, p).toString();

            case "modelLibrary.localCatalog":
                return new JSONArray().toString();

            case "modelLibrary.downloads":
                return new JSONArray().toString();

            case "modelLibrary.downloadLocal":
            case "modelLibrary.deleteLocal":
                return new JSONObject()
                        .put("ok", false)
                        .put("error", "手机端不支持本地 ONNX 权重下载，请在手机端直接使用在线模型渠道或在电脑端下载")
                        .toString();

            case "modelLibrary.resolvePatch":
                return resolvePatch(ctx, p).toString();

            case "modelLibrary.migrateFromBot":
                return migrateFromBot(ctx).toString();

            case "modelLibrary.exportSync":
                return exportSync(ctx, p).toString();

            case "modelLibrary.applySync":
                return applySync(ctx, p).toString();

            default:
                throw new UnsupportedOperationException("未知模型库方法：" + method);
        }
    }

    private static JSONObject upsertChannel(Context ctx, JSONObject p) throws Exception {
        JSONObject raw = loadRaw(ctx);
        JSONArray chs = raw.optJSONArray("channels");
        JSONObject vault = raw.optJSONObject("vault");
        String id = p.optString("id", "").trim();
        if (id.isEmpty()) id = "ch-" + UUID.randomUUID().toString().substring(0, 8);
        String name = p.optString("name", "").trim();
        String baseUrl = normalizeBaseUrl(p.optString("baseUrl", ""));
        if (name.isEmpty()) name = baseUrl.isEmpty() ? id : baseUrl;
        String protocol = p.optString("protocol", "openai").trim();
        if (protocol.isEmpty()) protocol = "openai";

        JSONObject existing = null;
        int idx = -1;
        for (int i = 0; i < chs.length(); i++) {
            JSONObject cur = chs.optJSONObject(i);
            if (cur != null && id.equals(cur.optString("id", ""))) {
                existing = cur;
                idx = i;
                break;
            }
        }
        JSONObject next = existing != null ? new JSONObject(existing.toString()) : new JSONObject();
        next.put("id", id);
        next.put("name", name);
        next.put("provider", p.optString("provider", next.optString("provider", "custom")));
        next.put("protocol", protocol);
        next.put("baseUrl", baseUrl);
        next.put("enabled", p.optBoolean("enabled", next.optBoolean("enabled", true)));
        next.put("isLocal", p.optBoolean("isLocal", next.optBoolean("isLocal", false)));
        next.put("note", p.optString("note", next.optString("note", "")));
        if (p.has("models") && p.optJSONArray("models") != null) {
            next.put("models", p.optJSONArray("models"));
        } else if (next.optJSONArray("models") == null) {
            next.put("models", new JSONArray());
        }
        next.put("updatedAt", System.currentTimeMillis());

        String apiKey = p.optString("apiKey", "");
        if (!apiKey.trim().isEmpty() && !"******".equals(apiKey.trim())) {
            vault.put(id, apiKey.trim());
        } else if (p.optBoolean("clearApiKey", false)) {
            vault.remove(id);
        }

        if (idx >= 0) chs.put(idx, next);
        else chs.put(next);
        saveRaw(ctx, raw);
        return sanitizeChannel(next, vault);
    }

    private static JSONObject findChannel(JSONObject raw, String channelId) {
        JSONArray chs = raw.optJSONArray("channels");
        if (chs == null || channelId == null) return null;
        for (int i = 0; i < chs.length(); i++) {
            JSONObject ch = chs.optJSONObject(i);
            if (ch != null && channelId.equals(ch.optString("id", ""))) return ch;
        }
        return null;
    }

    private static JSONObject fetchModels(Context ctx, JSONObject p) throws Exception {
        JSONObject raw = loadRaw(ctx);
        String channelId = p.optString("channelId", p.optString("id", "")).trim();
        JSONObject ch = findChannel(raw, channelId);
        String baseUrl = normalizeBaseUrl(p.optString("baseUrl", ch != null ? ch.optString("baseUrl", "") : ""));
        String apiKey = p.optString("apiKey", "").trim();
        if ((apiKey.isEmpty() || "******".equals(apiKey)) && ch != null) {
            apiKey = raw.optJSONObject("vault").optString(ch.optString("id", ""), "");
        }
        if (baseUrl.isEmpty()) throw new IllegalArgumentException("缺少 baseUrl");

        String urlStr = baseUrl.endsWith("/models") ? baseUrl : (baseUrl + "/models");
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        try {
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(15000);
            conn.setRequestProperty("Accept", "application/json");
            if (!apiKey.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + apiKey);
            int code = conn.getResponseCode();
            InputStream in = code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream();
            String body = readStreamBounded(in, 2 * 1024 * 1024);
            if (code < 200 || code >= 300) {
                throw new IllegalStateException("拉取模型列表失败（HTTP " + code + "）：" + body.substring(0, Math.min(180, body.length())));
            }
            JSONObject json = new JSONObject(body);
            JSONArray data = json.optJSONArray("data");
            if (data == null) data = json.optJSONArray("models");
            JSONArray models = new JSONArray();
            if (data != null) {
                for (int i = 0; i < data.length(); i++) {
                    Object item = data.opt(i);
                    String mid = item instanceof JSONObject
                            ? ((JSONObject) item).optString("id", ((JSONObject) item).optString("name", ""))
                            : String.valueOf(item);
                    mid = mid == null ? "" : mid.trim();
                    if (mid.isEmpty()) continue;
                    models.put(new JSONObject()
                            .put("id", mid)
                            .put("label", mid)
                            .put("category", classifyModelId(mid)));
                }
            }
            if (ch != null && models.length() > 0) {
                ch.put("models", models);
                ch.put("updatedAt", System.currentTimeMillis());
                saveRaw(ctx, raw);
            }
            return new JSONObject().put("models", models).put("count", models.length());
        } finally {
            conn.disconnect();
        }
    }

    private static JSONObject testModel(Context ctx, JSONObject p) throws Exception {
        JSONObject raw = loadRaw(ctx);
        String channelId = p.optString("channelId", "").trim();
        JSONObject ch = findChannel(raw, channelId);
        String baseUrl = normalizeBaseUrl(p.optString("baseUrl", ch != null ? ch.optString("baseUrl", "") : ""));
        String apiKey = p.optString("apiKey", "").trim();
        if ((apiKey.isEmpty() || "******".equals(apiKey)) && ch != null) {
            apiKey = raw.optJSONObject("vault").optString(ch.optString("id", ""), "");
        }
        String modelId = p.optString("modelId", p.optString("model", "")).trim();
        if (baseUrl.isEmpty()) throw new IllegalArgumentException("缺少 baseUrl");

        long t0 = System.currentTimeMillis();
        String urlStr = modelId.isEmpty()
                ? (baseUrl.endsWith("/models") ? baseUrl : baseUrl + "/models")
                : (baseUrl.endsWith("/chat/completions") ? baseUrl : baseUrl + "/chat/completions");
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        try {
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(15000);
            conn.setRequestProperty("Accept", "application/json");
            if (!apiKey.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + apiKey);
            if (!modelId.isEmpty()) {
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                JSONObject reqBody = new JSONObject()
                        .put("model", modelId)
                        .put("max_tokens", 8)
                        .put("messages", new JSONArray().put(new JSONObject().put("role", "user").put("content", "ping")));
                byte[] bytes = reqBody.toString().getBytes(StandardCharsets.UTF_8);
                try (OutputStream os = conn.getOutputStream()) { os.write(bytes); }
            } else {
                conn.setRequestMethod("GET");
            }
            int code = conn.getResponseCode();
            InputStream in = code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream();
            String body = readStreamBounded(in, 65536);
            long latencyMs = System.currentTimeMillis() - t0;
            boolean ok = code >= 200 && code < 300;
            return new JSONObject()
                    .put("ok", ok)
                    .put("status", code)
                    .put("latencyMs", latencyMs)
                    .put("message", ok ? ("连接正常（" + latencyMs + " ms）") : ("HTTP " + code + "：" + body.substring(0, Math.min(160, body.length()))));
        } finally {
            conn.disconnect();
        }
    }

    private static JSONObject resolvePatch(Context ctx, JSONObject p) throws Exception {
        String slot = p.optString("slot", "chat").trim();
        String channelId = p.optString("channelId", "").trim();
        String modelId = p.optString("modelId", p.optString("model", "")).trim();
        JSONObject raw = loadRaw(ctx);
        JSONObject ch = findChannel(raw, channelId);
        if (ch == null) throw new IllegalArgumentException("模型渠道不存在：" + channelId);
        String baseUrl = normalizeBaseUrl(ch.optString("baseUrl", ""));
        String apiKey = raw.optJSONObject("vault").optString(channelId, "");
        String protocol = ch.optString("protocol", "openai");
        String host = "";
        try { host = new URL(baseUrl).getHost().toLowerCase(Locale.ROOT); } catch (Throwable ignored) {}

        JSONObject patch = new JSONObject();
        JSONObject providerEntry = new JSONObject()
                .put("id", channelId)
                .put("name", ch.optString("name", channelId))
                .put("protocol", protocol)
                .put("baseUrl", baseUrl);

        if ("chat".equals(slot)) {
            JSONObject api = new JSONObject()
                    .put("protocol", protocol)
                    .put("baseUrl", baseUrl)
                    .put("model", modelId);
            if (!apiKey.isEmpty()) api.put("apiKey", apiKey);
            patch.put("api", api);
        } else if ("fallback".equals(slot)) {
            JSONObject fb = new JSONObject()
                    .put("enabled", true)
                    .put("protocol", protocol)
                    .put("baseUrl", baseUrl)
                    .put("model", modelId);
            if (!apiKey.isEmpty()) fb.put("apiKey", apiKey);
            patch.put("api", new JSONObject().put("fallback", fb));
        } else if ("vision".equals(slot)) {
            JSONObject api = new JSONObject().put("vision", true);
            JSONObject vis = new JSONObject()
                    .put("enabled", true)
                    .put("baseUrl", baseUrl)
                    .put("model", modelId);
            if (!apiKey.isEmpty()) vis.put("apiKey", apiKey);
            api.put("visionModel", modelId);
            patch.put("api", api);
            patch.put("vision", vis);
        } else if ("memory".equals(slot)) {
            JSONObject mem = new JSONObject()
                    .put("provider", channelId)
                    .put("model", modelId);
            patch.put("memory", mem);
            patch.put("providers", new JSONArray().put(providerEntry));
            if (!apiKey.isEmpty()) patch.put("providerKeys", new JSONObject().put(channelId, apiKey));
        } else if ("embedding".equals(slot)) {
            JSONObject emb = new JSONObject()
                    .put("enabled", true)
                    .put("mode", "api")
                    .put("baseUrl", baseUrl)
                    .put("model", modelId);
            if (!apiKey.isEmpty()) emb.put("apiKey", apiKey);
            patch.put("embedding", emb);
            patch.put("memory", new JSONObject().put("embeddingProvider", channelId).put("embeddingModel", modelId));
            patch.put("providers", new JSONArray().put(providerEntry));
            if (!apiKey.isEmpty()) patch.put("providerKeys", new JSONObject().put(channelId, apiKey));
        } else if ("rerank".equals(slot)) {
            JSONObject rr = new JSONObject()
                    .put("enabled", true)
                    .put("mode", "api")
                    .put("baseUrl", baseUrl)
                    .put("model", modelId);
            if (!apiKey.isEmpty()) rr.put("apiKey", apiKey);
            patch.put("rerank", rr);
        } else if ("image".equals(slot)) {
            JSONObject img = new JSONObject()
                    .put("enabled", true)
                    .put("baseUrl", baseUrl)
                    .put("model", modelId);
            if (!apiKey.isEmpty()) {
                img.put("apiKey", apiKey);
                if (!host.isEmpty()) img.put("apiKeyHost", host);
            }
            patch.put("imageGen", img);
        } else if ("video".equals(slot)) {
            JSONObject vid = new JSONObject()
                    .put("enabled", true)
                    .put("adapter", "auto")
                    .put("baseUrl", baseUrl)
                    .put("model", modelId);
            if (!apiKey.isEmpty()) {
                vid.put("apiKey", apiKey);
                if (!host.isEmpty()) vid.put("apiKeyHost", host);
            }
            patch.put("videoGen", vid);
        } else if ("tts".equals(slot)) {
            JSONObject tts = new JSONObject()
                    .put("enabled", true)
                    .put("baseUrl", baseUrl)
                    .put("model", modelId);
            if (!apiKey.isEmpty()) tts.put("apiKey", apiKey);
            patch.put("tts", tts);
        } else if ("asr".equals(slot)) {
            JSONObject asr = new JSONObject()
                    .put("enabled", true)
                    .put("baseUrl", baseUrl)
                    .put("model", modelId);
            if (!apiKey.isEmpty()) asr.put("apiKey", apiKey);
            patch.put("asr", asr);
        }
        return patch;
    }

    private static JSONObject migrateFromBot(Context ctx) throws Exception {
        File cfgFile = new File(ctx.getFilesDir(), "rootfs/agent/data/config.json");
        int imported = 0;
        if (cfgFile.isFile() && cfgFile.length() > 0) {
            String text = new String(java.nio.file.Files.readAllBytes(cfgFile.toPath()), StandardCharsets.UTF_8);
            JSONObject cfg = new JSONObject(text);
            JSONObject api = cfg.optJSONObject("api");
            if (api != null && !api.optString("baseUrl", "").trim().isEmpty()) {
                String base = normalizeBaseUrl(api.optString("baseUrl", ""));
                String model = api.optString("model", "").trim();
                JSONArray models = new JSONArray();
                if (!model.isEmpty()) {
                    models.put(new JSONObject().put("id", model).put("label", model).put("category", "chat"));
                }
                JSONObject chReq = new JSONObject()
                        .put("name", "手机主模型（归集）")
                        .put("protocol", api.optString("protocol", "openai"))
                        .put("baseUrl", base)
                        .put("apiKey", api.optString("apiKey", ""))
                        .put("models", models);
                upsertChannel(ctx, chReq);
                imported++;
            }
        }
        return new JSONObject().put("imported", imported).put("library", getLibraryView(ctx));
    }

    private static JSONObject exportSync(Context ctx, JSONObject p) throws Exception {
        boolean includeKeys = p.optBoolean("includeKeys", true);
        JSONArray filterIds = p.optJSONArray("channelIds");
        List<String> wantIds = new ArrayList<String>();
        if (filterIds != null) {
            for (int i = 0; i < filterIds.length(); i++) {
                String s = filterIds.optString(i, "").trim();
                if (!s.isEmpty()) wantIds.add(s);
            }
        }
        JSONObject raw = loadRaw(ctx);
        JSONArray chs = raw.optJSONArray("channels");
        JSONObject vault = raw.optJSONObject("vault");
        JSONArray outChs = new JSONArray();
        for (int i = 0; i < chs.length(); i++) {
            JSONObject ch = chs.optJSONObject(i);
            if (ch == null) continue;
            String id = ch.optString("id", "");
            if (!wantIds.isEmpty() && !wantIds.contains(id)) continue;
            JSONObject copy = new JSONObject(ch.toString());
            if (includeKeys && vault != null && vault.has(id)) {
                copy.put("apiKey", vault.optString(id, ""));
            } else {
                copy.remove("apiKey");
            }
            outChs.put(copy);
        }
        return new JSONObject()
                .put("schemaVersion", 1)
                .put("exportedAt", System.currentTimeMillis())
                .put("includeKeys", includeKeys)
                .put("channels", outChs)
                .put("preferences", raw.optJSONObject("preferences"));
    }

    private static JSONObject applySync(Context ctx, JSONObject p) throws Exception {
        JSONObject payload = p.optJSONObject("payload") != null ? p.optJSONObject("payload") : p;
        String mode = p.optString("mode", "merge");
        boolean includeKeys = p.optBoolean("includeKeys", true);
        JSONArray incoming = payload.optJSONArray("channels");
        JSONObject raw = loadRaw(ctx);
        if ("replace".equals(mode)) {
            raw.put("channels", new JSONArray());
            raw.put("vault", new JSONObject());
            saveRaw(ctx, raw);
        }
        int applied = 0;
        if (incoming != null) {
            for (int i = 0; i < incoming.length(); i++) {
                JSONObject ch = incoming.optJSONObject(i);
                if (ch == null) continue;
                JSONObject req = new JSONObject(ch.toString());
                if (!includeKeys) req.remove("apiKey");
                upsertChannel(ctx, req);
                applied++;
            }
        }
        return new JSONObject().put("applied", applied).put("mode", mode).put("library", getLibraryView(ctx));
    }

    private static String readStreamBounded(InputStream in, int maxBytes) throws Exception {
        if (in == null) return "";
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                int take = Math.min(n, maxBytes - bos.size());
                if (take > 0) bos.write(buf, 0, take);
                if (bos.size() >= maxBytes) break;
            }
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            try { in.close(); } catch (Throwable ignored) {}
        }
    }
}
