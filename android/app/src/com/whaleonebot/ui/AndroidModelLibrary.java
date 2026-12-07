package com.whaleonebot.ui;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * [layer: shell-android] 手机端统一模型库真源与全量 RPC 引擎（与桌面 model-library.mjs Schema 100% 对齐）。
 *
 * <p>设计要点（对齐 2026-12-05 18 题需求 Q1/Q7/Q8/Q9）：
 * <ul>
 *   <li>唯一真源：{@code files/model-library.json}；首次为空时自动从现有机器人 {@code config.json}
 *       （含 {@code providers[]}/{@code providerKeys}/{@code api}/{@code embedding}/{@code rerank}/{@code tts}/{@code asr}/{@code imageGen}/{@code videoGen}）无损归集导入；</li>
 *   <li>双向同步：通过本库增改删或接收桌面 P2P 同步后，自动将有效渠道无损同步回机器人 {@code config.json} 的 {@code providers[]}/{@code providerKeys}，手机原生 UI 与桌面端完全一致；</li>
 *   <li>密钥仅存于本地 {@code vault}，对外 {@code modelLibrary.get} 同时返回 {@code hasKey} 与 {@code hasApiKey}，绝不回显明文；</li>
 *   <li>解除手机本地轻量模型一刀切禁令：支持 HF-Mirror / ModelScope 国内镜像流式下载轻量向量、重排与开源语音（whisper.cpp / sherpa-onnx / kokoro-onnx）权重及免 Key edge-tts，&gt;500MB 模型显式标记内存风险提示。</li>
 * </ul>
 */
public final class AndroidModelLibrary {

    private static final Object LOCK = new Object();
    private static final ConcurrentHashMap<String, JSONObject> DOWNLOADS = new ConcurrentHashMap<String, JSONObject>();
    private static final Set<String> ACTIVE_DOWNLOAD_IDS = java.util.Collections.synchronizedSet(new HashSet<String>());

    public static final String SILICONFLOW_URL = "https://cloud.siliconflow.cn";

    private AndroidModelLibrary() {}

    private static File storeFile(Context ctx) {
        return new File(ctx.getFilesDir(), "model-library.json");
    }

    private static File modelsRootDir(Context ctx) {
        return new File(ctx.getFilesDir(), "rootfs/agent/data/models");
    }

    private static File legacyConfigFile(Context ctx) {
        return new File(ctx.getFilesDir(), "rootfs/agent/data/config.json");
    }

    private static JSONObject defaultPreferences() throws Exception {
        return new JSONObject()
                .put("hfMirror", "https://hf-mirror.com")
                .put("mirrorPreference", "hf-mirror")
                .put("customMirror", "")
                .put("modelScopeEnabled", true)
                .put("proxyUrl", "");
    }

    private static JSONObject loadRaw(Context ctx) {
        synchronized (LOCK) {
            File f = storeFile(ctx);
            JSONObject obj = null;
            if (f.isFile() && f.length() > 0 && f.length() < 8 * 1024 * 1024) {
                try {
                    String s = new String(java.nio.file.Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
                    obj = new JSONObject(s);
                } catch (Throwable ignored) {}
            }
            boolean isFresh = (obj == null);
            if (obj == null) {
                obj = new JSONObject();
                try {
                    obj.put("schemaVersion", 2);
                    obj.put("updatedAt", System.currentTimeMillis());
                    obj.put("preferences", defaultPreferences());
                    obj.put("channels", new JSONArray());
                    obj.put("vault", new JSONObject());
                    obj.put("autoMigratedAt", 0L);
                } catch (Throwable ignored) {}
            } else {
                try {
                    if (obj.optJSONArray("channels") == null) obj.put("channels", new JSONArray());
                    if (obj.optJSONObject("vault") == null) obj.put("vault", new JSONObject());
                    if (obj.optJSONObject("preferences") == null) obj.put("preferences", defaultPreferences());
                } catch (Throwable ignored) {}
            }
            // 首次为空或尚未自动导入过：自动从现有机器人 config.json 无损归集，消除双轨割裂（Q1）
            if (isFresh || (obj.optJSONArray("channels").length() == 0 && obj.optLong("autoMigratedAt", 0L) == 0L)) {
                try {
                    int imported = importFromBotConfigsLocked(ctx, obj);
                    obj.put("autoMigratedAt", System.currentTimeMillis());
                    if (imported > 0 || !f.isFile()) {
                        saveRawLocked(ctx, obj);
                    }
                } catch (Throwable ignored) {}
            }
            return obj;
        }
    }

    private static void saveRawLocked(Context ctx, JSONObject doc) throws Exception {
        doc.put("schemaVersion", 2);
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

    private static void saveRaw(Context ctx, JSONObject doc) throws Exception {
        synchronized (LOCK) {
            saveRawLocked(ctx, doc);
        }
    }

    private static String normalizeBaseUrl(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    private static boolean isLoopbackUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return false;
        try {
            String h = new URL(rawUrl.trim()).getHost().toLowerCase(Locale.ROOT);
            return "127.0.0.1".equals(h) || "localhost".equals(h) || "::1".equals(h) || "[::1]".equals(h) || "0.0.0.0".equals(h);
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static String rewriteLoopbackHost(String rawUrl, String targetHost) {
        if (targetHost == null || targetHost.trim().isEmpty() || !isLoopbackUrl(rawUrl)) return rawUrl;
        try {
            URL u = new URL(rawUrl.trim());
            int port = u.getPort();
            String auth = port > 0 ? (targetHost.trim() + ":" + port) : targetHost.trim();
            String path = u.getPath() == null ? "" : u.getPath();
            String q = u.getQuery() == null ? "" : ("?" + u.getQuery());
            return normalizeBaseUrl(u.getProtocol() + "://" + auth + path + q);
        } catch (Throwable ignored) {
            return rawUrl;
        }
    }

    private static String normalizeCategory(String rawCat, String modelId) {
        String c = rawCat == null ? "" : rawCat.trim().toLowerCase(Locale.ROOT);
        if ("chat".equals(c) || "llm".equals(c) || "text".equals(c) || "vision".equals(c)) return "llm";
        if ("asr".equals(c) || "stt".equals(c) || "tts".equals(c) || "audio".equals(c) || "voice".equals(c)) return "audio";
        if ("image".equals(c) || "video".equals(c) || "embedding".equals(c) || "rerank".equals(c)) return c;
        return classifyModelObject(modelId, "").optString("category", "llm");
    }

    private static String inferAudioSubtype(String low, String rawCat) {
        if ("asr".equals(rawCat) || "stt".equals(rawCat)) return "asr";
        if ("tts".equals(rawCat)) return "tts";
        if (low.contains("whisper") || low.contains("sensevoice") || low.contains("paraformer") || low.contains("funasr") || low.contains("asr") || low.contains("stt") || low.contains("transcribe")) {
            return "asr";
        }
        return "tts";
    }

    private static JSONObject classifyModelObject(String rawId, String hintCategory) {
        String id = rawId == null ? "" : rawId.trim();
        String low = id.toLowerCase(Locale.ROOT);
        String cat = "";
        String subtype = "";
        if (hintCategory != null && !hintCategory.trim().isEmpty()) {
            String h = hintCategory.trim().toLowerCase(Locale.ROOT);
            if ("chat".equals(h) || "llm".equals(h)) cat = "llm";
            else if ("asr".equals(h) || "stt".equals(h)) { cat = "audio"; subtype = "asr"; }
            else if ("tts".equals(h)) { cat = "audio"; subtype = "tts"; }
            else if ("audio".equals(h)) { cat = "audio"; subtype = inferAudioSubtype(low, ""); }
            else if ("image".equals(h) || "video".equals(h) || "embedding".equals(h) || "rerank".equals(h)) cat = h;
        }
        if (cat.isEmpty()) {
            if (low.contains("rerank") || low.contains("bge-reranker") || low.contains("bce-reranker")) {
                cat = "rerank";
            } else if (low.contains("embed") || low.contains("bge-m3") || low.contains("bge-small") || low.contains("bge-base") || low.contains("bge-large") || low.contains("m3e-") || low.contains("text-embedding")) {
                cat = "embedding";
            } else if (low.contains("wanx") && low.contains("v") || low.contains("seedance") || low.contains("veo") || low.contains("sora") || low.contains("kling") || low.contains("cogvideo") || low.contains("t2v") || low.contains("i2v") || low.contains("video-gen")) {
                cat = "video";
            } else if (low.contains("flux") || low.contains("dall-e") || low.contains("gpt-image") || low.contains("sdxl") || low.contains("stable-diffusion") || low.contains("kolors") || low.contains("imagen") || low.contains("cogview") || low.contains("seedream") || low.contains("t2i")) {
                cat = "image";
            } else if (low.contains("whisper") || low.contains("sensevoice") || low.contains("paraformer") || low.contains("funasr") || low.contains("asr") || low.contains("stt")) {
                cat = "audio";
                subtype = "asr";
            } else if (low.contains("tts") || low.contains("cosyvoice") || low.contains("fish-speech") || low.contains("kokoro") || low.contains("speech-") || low.contains("chattts") || low.contains("f5-tts") || low.contains("vits")) {
                cat = "audio";
                subtype = "tts";
            } else {
                cat = "llm";
            }
        }
        JSONArray tags = new JSONArray();
        if ("llm".equals(cat)) {
            if (low.contains("vision") || low.contains("-vl") || low.contains("gpt-4o") || low.contains("gpt-4.1") || low.contains("gemini") || low.contains("claude-3") || low.contains("claude-4") || low.contains("qvq") || low.contains("glm-4v")) {
                tags.put("vision");
            }
            if (low.contains("reasoner") || low.contains("thinking") || low.contains("-r1") || low.contains("qwq") || low.contains("qvq") || low.contains("gemini-2.5") || low.contains("opus")) {
                tags.put("reasoning");
            }
            if (low.contains("gpt-") || low.contains("claude") || low.contains("gemini") || low.contains("deepseek") || low.contains("qwen") || low.contains("glm-4") || low.contains("moonshot") || low.contains("kimi") || low.contains("doubao")) {
                tags.put("tools");
            }
        }
        JSONObject out = new JSONObject();
        try {
            out.put("id", id);
            out.put("name", id);
            out.put("label", id);
            out.put("category", cat);
            out.put("subtype", subtype);
            out.put("tags", tags);
            out.put("enabled", true);
        } catch (Throwable ignored) {}
        return out;
    }

    private static JSONArray normalizeModelsArray(JSONArray rawModels) {
        JSONArray out = new JSONArray();
        if (rawModels == null) return out;
        Set<String> seen = new HashSet<String>();
        for (int i = 0; i < rawModels.length(); i++) {
            Object item = rawModels.opt(i);
            if (item == null) continue;
            JSONObject obj;
            if (item instanceof JSONObject) {
                JSONObject src = (JSONObject) item;
                String id = src.optString("id", src.optString("name", src.optString("label", ""))).trim();
                if (id.isEmpty() || !seen.add(id)) continue;
                String hint = src.optString("category", "");
                String rawSub = src.optString("subtype", "");
                obj = classifyModelObject(id, !rawSub.isEmpty() && "audio".equalsIgnoreCase(hint) ? rawSub : hint);
                try {
                    String display = src.optString("name", src.optString("label", id)).trim();
                    if (!display.isEmpty()) {
                        obj.put("name", display);
                        obj.put("label", display);
                    }
                    if (!rawSub.isEmpty()) obj.put("subtype", rawSub);
                    if (src.has("localPath")) obj.put("localPath", src.optString("localPath", ""));
                    if (src.has("runtime")) obj.put("runtime", src.optString("runtime", ""));
                    if (src.has("adapter")) obj.put("adapter", src.optString("adapter", ""));
                    if (src.has("enabled")) obj.put("enabled", src.optBoolean("enabled", true));
                } catch (Throwable ignored) {}
            } else {
                String id = String.valueOf(item).trim();
                if (id.isEmpty() || !seen.add(id)) continue;
                obj = classifyModelObject(id, "");
            }
            out.put(obj);
        }
        return out;
    }

    private static String inferChannelKind(JSONObject ch) {
        String k = ch.optString("kind", "").trim();
        if ("cloud".equals(k) || "local".equals(k) || "local-pool".equals(k)) return k;
        String proto = ch.optString("protocol", "").trim().toLowerCase(Locale.ROOT);
        if ("local-onnx".equals(proto) || "local-audio".equals(proto) || "ollama".equals(proto) || ch.optBoolean("isLocal", false)) {
            return "local";
        }
        String base = ch.optString("baseUrl", "");
        if (isLoopbackUrl(base)) {
            if (base.contains(":8317") || base.contains(":3000") || base.contains(":4000")) return "local-pool";
            return "local";
        }
        return "cloud";
    }

    private static JSONObject sanitizeChannel(JSONObject ch, JSONObject vault) throws Exception {
        JSONObject out = new JSONObject(ch.toString());
        String id = out.optString("id", "");
        String key = vault != null ? vault.optString(id, "") : "";
        boolean hasKey = !key.trim().isEmpty();
        out.remove("apiKey");
        out.put("hasKey", hasKey);
        out.put("hasApiKey", hasKey);
        String kind = inferChannelKind(out);
        out.put("kind", kind);
        out.put("isLocal", "local".equals(kind) || "local-pool".equals(kind));
        out.put("isLoopback", isLoopbackUrl(out.optString("baseUrl", "")));
        if (!out.has("presetId")) out.put("presetId", out.optString("provider", "custom"));
        if (!out.has("lanBaseUrl")) out.put("lanBaseUrl", "");
        out.put("models", normalizeModelsArray(out.optJSONArray("models")));
        return out;
    }

    private static JSONArray buildCategories() throws Exception {
        return new JSONArray()
                .put(new JSONObject().put("id", "llm").put("label", "大语言模型 (LLM)").put("shortLabel", "LLM").put("icon", "🧠"))
                .put(new JSONObject().put("id", "audio").put("label", "语音模型 (ASR / TTS)").put("shortLabel", "语音").put("icon", "🎙️"))
                .put(new JSONObject().put("id", "image").put("label", "图像生成").put("shortLabel", "图像生成").put("icon", "🎨"))
                .put(new JSONObject().put("id", "video").put("label", "视频生成").put("shortLabel", "视频生成").put("icon", "🎬"))
                .put(new JSONObject().put("id", "embedding").put("label", "向量模型 (Embedding)").put("shortLabel", "向量").put("icon", "🧭"))
                .put(new JSONObject().put("id", "rerank").put("label", "重排模型 (Rerank)").put("shortLabel", "重排").put("icon", "⚖️"));
    }

    private static JSONArray buildPresets() throws Exception {
        JSONArray arr = new JSONArray();
        arr.put(preset("deepseek", "DeepSeek", "cloud", "openai", "https://api.deepseek.com/v1", new String[]{"deepseek-chat", "deepseek-reasoner"}));
        arr.put(preset("siliconflow", "硅基流动 SiliconFlow", "cloud", "openai", "https://api.siliconflow.cn/v1",
                new String[]{"Qwen/Qwen2.5-72B-Instruct", "BAAI/bge-m3", "BAAI/bge-reranker-v2-m3", "FunAudioLLM/SenseVoiceSmall", "FunAudioLLM/CosyVoice2-0.5B"}));
        arr.put(preset("dashscope", "阿里百炼 DashScope", "cloud", "openai", "https://dashscope.aliyuncs.com/compatible-mode/v1",
                new String[]{"qwen-plus", "qwen-vl-max", "text-embedding-v3"}));
        arr.put(preset("volcengine", "火山方舟 / 即梦", "cloud", "openai", "https://ark.cn-beijing.volces.com/api/v3", new String[]{"doubao-1-5-pro-32k-250115"}));
        arr.put(preset("zhipu", "智谱 BigModel", "cloud", "openai", "https://open.bigmodel.cn/api/paas/v4", new String[]{"glm-4-plus", "embedding-3"}));
        arr.put(preset("kimi", "月之暗面 Kimi", "cloud", "openai", "https://api.moonshot.cn/v1", new String[]{"moonshot-v1-8k"}));
        arr.put(preset("openai", "OpenAI", "cloud", "openai", "https://api.openai.com/v1", new String[]{"gpt-4o-mini", "text-embedding-3-small"}));
        arr.put(preset("gemini", "Google Gemini / Veo", "cloud", "openai", "https://generativelanguage.googleapis.com/v1beta/openai", new String[]{"gemini-2.5-flash"}));
        arr.put(preset("openrouter", "OpenRouter", "cloud", "openai", "https://openrouter.ai/api/v1", new String[]{"anthropic/claude-sonnet-4"}));
        arr.put(preset("edge-tts", "Edge-TTS（免费免 Key 神经网络语音）", "cloud", "edge-tts", "", new String[]{"zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural", "zh-CN-XiaoyiNeural"}));
        return arr;
    }

    private static JSONObject preset(String id, String name, String kind, String protocol, String baseUrl, String[] models) throws Exception {
        JSONArray ms = new JSONArray();
        for (String m : models) ms.put(classifyModelObject(m, "edge-tts".equals(protocol) ? "tts" : ""));
        return new JSONObject()
                .put("id", id)
                .put("name", name)
                .put("kind", kind)
                .put("protocol", protocol)
                .put("baseUrl", baseUrl)
                .put("sampleModels", ms);
    }

    private static JSONObject localItem(String id, String name, String category, String subtype, String runtime, int sizeMB, String lang,
                                        boolean recommended, String desc, String ollamaModel, JSONArray files) throws Exception {
        boolean heavy = sizeMB > 500;
        JSONObject o = new JSONObject()
                .put("id", id)
                .put("name", name)
                .put("category", category)
                .put("subtype", subtype)
                .put("runtime", runtime)
                .put("sizeMB", sizeMB)
                .put("lang", lang)
                .put("recommended", recommended)
                .put("heavyWarning", heavy)
                .put("mobileNote", heavy ? "体积 > 500MB，手机内存占用较高，建议优先使用硅基流动或更轻量模型" : "")
                .put("desc", desc)
                .put("ollamaModel", ollamaModel == null ? "" : ollamaModel)
                .put("files", files);
        return o;
    }

    private static JSONObject fileSpec(String rel, String hfRepo, String hfPath, String msRepo, String msPath) throws Exception {
        return new JSONObject()
                .put("rel", rel)
                .put("hfRepo", hfRepo)
                .put("hfPath", hfPath)
                .put("msRepo", msRepo == null ? "" : msRepo)
                .put("msPath", msPath == null ? "" : msPath);
    }

    private static JSONArray rawLocalCatalog() throws Exception {
        JSONArray arr = new JSONArray();
        // 向量模型
        arr.put(localItem("bge-small-zh-v1.5-onnx-int8", "BGE-Small-ZH v1.5 (ONNX INT8)", "embedding", "", "onnx", 24, "中文轻量", true,
                "超轻量中文向量模型，手机/PC 均流畅运行，内存 < 80MB。", "quentinz/bge-small-zh-v1.5",
                new JSONArray()
                        .put(fileSpec("onnx/model_quantized.onnx", "Xenova/bge-small-zh-v1.5", "onnx/model_quantized.onnx", "BAAI/bge-small-zh-v1.5", "onnx/model.onnx"))
                        .put(fileSpec("tokenizer.json", "Xenova/bge-small-zh-v1.5", "tokenizer.json", "BAAI/bge-small-zh-v1.5", "tokenizer.json"))
                        .put(fileSpec("tokenizer_config.json", "Xenova/bge-small-zh-v1.5", "tokenizer_config.json", "BAAI/bge-small-zh-v1.5", "tokenizer_config.json"))
                        .put(fileSpec("config.json", "Xenova/bge-small-zh-v1.5", "config.json", "BAAI/bge-small-zh-v1.5", "config.json"))));
        arr.put(localItem("bge-base-zh-v1.5-onnx-int8", "BGE-Base-ZH v1.5 (ONNX INT8)", "embedding", "", "onnx", 98, "中文均衡", false,
                "中文精度更高的均衡版向量模型，适合中大型知识库。", "quentinz/bge-base-zh-v1.5",
                new JSONArray()
                        .put(fileSpec("onnx/model_quantized.onnx", "Xenova/bge-base-zh-v1.5", "onnx/model_quantized.onnx", "BAAI/bge-base-zh-v1.5", "onnx/model.onnx"))
                        .put(fileSpec("tokenizer.json", "Xenova/bge-base-zh-v1.5", "tokenizer.json", "BAAI/bge-base-zh-v1.5", "tokenizer.json"))
                        .put(fileSpec("tokenizer_config.json", "Xenova/bge-base-zh-v1.5", "tokenizer_config.json", "BAAI/bge-base-zh-v1.5", "tokenizer_config.json"))
                        .put(fileSpec("config.json", "Xenova/bge-base-zh-v1.5", "config.json", "BAAI/bge-base-zh-v1.5", "config.json"))));
        arr.put(localItem("bge-m3-onnx-int8", "BGE-M3 (多语 ONNX INT8)", "embedding", "", "onnx", 560, "多语长文", false,
                "支持 8192 Token 长上下文的高精度多语向量模型（体积较大，手机推荐改用硅基流动在线版）。", "bge-m3",
                new JSONArray()
                        .put(fileSpec("onnx/model_quantized.onnx", "Xenova/bge-m3", "onnx/model_quantized.onnx", "BAAI/bge-m3", "onnx/model.onnx"))
                        .put(fileSpec("tokenizer.json", "Xenova/bge-m3", "tokenizer.json", "BAAI/bge-m3", "tokenizer.json"))
                        .put(fileSpec("tokenizer_config.json", "Xenova/bge-m3", "tokenizer_config.json", "BAAI/bge-m3", "tokenizer_config.json"))
                        .put(fileSpec("config.json", "Xenova/bge-m3", "config.json", "BAAI/bge-m3", "config.json"))));
        // 重排模型
        arr.put(localItem("bge-reranker-base-onnx-int8", "BGE-Reranker-Base (ONNX INT8)", "rerank", "", "onnx", 112, "中英精排", true,
                "轻量跨编码器重排模型，显著提升知识库与记忆召回精准度。", "dengcao/bge-reranker-base",
                new JSONArray()
                        .put(fileSpec("onnx/model_quantized.onnx", "Xenova/bge-reranker-base", "onnx/model_quantized.onnx", "BAAI/bge-reranker-base", "onnx/model.onnx"))
                        .put(fileSpec("tokenizer.json", "Xenova/bge-reranker-base", "tokenizer.json", "BAAI/bge-reranker-base", "tokenizer.json"))
                        .put(fileSpec("tokenizer_config.json", "Xenova/bge-reranker-base", "tokenizer_config.json", "BAAI/bge-reranker-base", "tokenizer_config.json"))
                        .put(fileSpec("config.json", "Xenova/bge-reranker-base", "config.json", "BAAI/bge-reranker-base", "config.json"))));
        arr.put(localItem("bge-reranker-v2-m3-onnx-int8", "BGE-Reranker-v2-M3 (ONNX INT8)", "rerank", "", "onnx", 565, "多语高精排", false,
                "旗舰多语重排模型量化版（>500MB，手机内存受限时建议用硅基流动在线重排）。", "dengcao/bge-reranker-v2-m3",
                new JSONArray()
                        .put(fileSpec("onnx/model_quantized.onnx", "onnx-community/bge-reranker-v2-m3-ONNX", "onnx/model_quantized.onnx", "BAAI/bge-reranker-v2-m3", "onnx/model.onnx"))
                        .put(fileSpec("tokenizer.json", "onnx-community/bge-reranker-v2-m3-ONNX", "tokenizer.json", "BAAI/bge-reranker-v2-m3", "tokenizer.json"))
                        .put(fileSpec("tokenizer_config.json", "onnx-community/bge-reranker-v2-m3-ONNX", "tokenizer_config.json", "BAAI/bge-reranker-v2-m3", "tokenizer_config.json"))
                        .put(fileSpec("config.json", "onnx-community/bge-reranker-v2-m3-ONNX", "config.json", "BAAI/bge-reranker-v2-m3", "config.json"))));
        // 开源免费语音转写 (STT)
        arr.put(localItem("whisper-cpp-tiny", "Whisper.cpp Tiny (GGML 多语)", "audio", "asr", "whisper.cpp", 75, "超轻量 STT", false,
                "Whisper 极速轻量版，适合老旧手机与低配环境离线转写语音。", "",
                new JSONArray().put(fileSpec("ggml-tiny.bin", "ggerganov/whisper.cpp", "ggml-tiny.bin", "AI-ModelScope/whisper.cpp", "ggml-tiny.bin"))));
        arr.put(localItem("whisper-cpp-base", "Whisper.cpp Base (GGML 多语)", "audio", "asr", "whisper.cpp", 142, "轻量 STT", true,
                "Whisper 均衡入门版，手机 ARM64 与 PC 离线语音转写均流畅。", "",
                new JSONArray().put(fileSpec("ggml-base.bin", "ggerganov/whisper.cpp", "ggml-base.bin", "AI-ModelScope/whisper.cpp", "ggml-base.bin"))));
        arr.put(localItem("whisper-cpp-small", "Whisper.cpp Small (GGML 中文增强)", "audio", "asr", "whisper.cpp", 466, "高准 STT", false,
                "中文识别准确率大幅提升的本地离线 Whisper 模型。", "",
                new JSONArray().put(fileSpec("ggml-small.bin", "ggerganov/whisper.cpp", "ggml-small.bin", "AI-ModelScope/whisper.cpp", "ggml-small.bin"))));
        arr.put(localItem("whisper-cpp-large-v3-turbo-q5", "Whisper.cpp Large-v3-Turbo Q5 (GGML)", "audio", "asr", "whisper.cpp", 574, "旗舰 STT", false,
                "Whisper v3 Turbo 量化旗舰版（>500MB，推荐 PC/高内存设备）。", "",
                new JSONArray().put(fileSpec("ggml-large-v3-turbo-q5_0.bin", "ggerganov/whisper.cpp", "ggml-large-v3-turbo-q5_0.bin", "AI-ModelScope/whisper.cpp", "ggml-large-v3-turbo-q5_0.bin"))));
        arr.put(localItem("sherpa-onnx-sensevoice-small-int8", "Sherpa-ONNX SenseVoiceSmall (INT8)", "audio", "asr", "sherpa-onnx", 228, "中英日韩粤", true,
                "阿里达摩院开源 SenseVoiceSmall 量化版，中文精度极高、ARM64 手机与 PC 均轻量离线可跑。", "",
                new JSONArray()
                        .put(fileSpec("model.int8.onnx", "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17", "model.int8.onnx", "iic/SenseVoiceSmall", "model.int8.onnx"))
                        .put(fileSpec("tokens.txt", "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17", "tokens.txt", "iic/SenseVoiceSmall", "tokens.txt"))));
        // 开源免费语音输出 (TTS)
        arr.put(localItem("edge-tts-free", "Edge-TTS（微软免费神经网络语音）", "audio", "tts", "edge-tts", 0, "免 Key 零占用", true,
                "免费免 API Key、零本地算力与存储占用，内置晓晓/云希/晓伊等自然中文音色，手机与 PC 均推荐首选。", "",
                new JSONArray()));
        arr.put(localItem("sherpa-onnx-vits-zh-fanchen", "Sherpa-ONNX VITS 中文离线语音", "audio", "tts", "sherpa-onnx", 78, "离线中文 TTS", false,
                "轻量开源离线中文语音合成（ONNX），手机 ARM64 与 PC 无网可跑。", "",
                new JSONArray()
                        .put(fileSpec("vits-zh-hf-fanchen-C.onnx", "csukuangfj/vits-zh-hf-fanchen-C", "vits-zh-hf-fanchen-C.onnx", "", ""))
                        .put(fileSpec("tokens.txt", "csukuangfj/vits-zh-hf-fanchen-C", "tokens.txt", "", ""))
                        .put(fileSpec("lexicon.txt", "csukuangfj/vits-zh-hf-fanchen-C", "lexicon.txt", "", ""))));
        arr.put(localItem("kokoro-onnx-v1-int8", "Kokoro-ONNX v1.0 (INT8 多语 TTS)", "audio", "tts", "kokoro-onnx", 92, "自然拟人 TTS", false,
                "热门开源高自然度轻量 TTS（82M 参数 INT8 量化），支持中英文离线合成。", "",
                new JSONArray()
                        .put(fileSpec("kokoro-v1.0.int8.onnx", "onnx-community/Kokoro-82M-v1.0-ONNX", "onnx/model_quantized.onnx", "", ""))
                        .put(fileSpec("voices-v1.0.bin", "onnx-community/Kokoro-82M-v1.0-ONNX", "voices/zf_xiaoxiao.bin", "", ""))));
        return arr;
    }

    public static JSONArray getLocalCatalog(Context ctx) throws Exception {
        JSONArray raw = rawLocalCatalog();
        File root = modelsRootDir(ctx);
        for (int i = 0; i < raw.length(); i++) {
            JSONObject item = raw.getJSONObject(i);
            String id = item.getString("id");
            String runtime = item.optString("runtime", "");
            boolean installed;
            File dir = new File(root, id);
            if ("edge-tts".equals(runtime)) {
                installed = true;
            } else {
                JSONArray files = item.optJSONArray("files");
                installed = files != null && files.length() > 0;
                if (installed) {
                    for (int j = 0; j < files.length(); j++) {
                        File f = new File(dir, files.getJSONObject(j).getString("rel"));
                        if (!f.isFile() || f.length() <= 0) { installed = false; break; }
                    }
                }
            }
            item.put("installed", installed);
            item.put("localPath", "edge-tts".equals(runtime) ? "" : dir.getAbsolutePath());
            JSONObject dl = DOWNLOADS.get(id);
            if (dl != null) item.put("download", dl);
        }
        return raw;
    }

    public static JSONObject loadLibraryView(Context ctx) throws Exception {
        return getLibraryView(ctx);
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
        JSONObject pref = raw.optJSONObject("preferences") != null ? raw.optJSONObject("preferences") : defaultPreferences();
        String mirrorPref = pref.optString("mirrorPreference", "hf-mirror");
        if (mirrorPref.isEmpty()) mirrorPref = "hf-mirror";
        return new JSONObject()
                .put("schemaVersion", raw.optInt("schemaVersion", 2))
                .put("updatedAt", raw.optLong("updatedAt", System.currentTimeMillis()))
                .put("preferences", pref)
                .put("mirrorPreference", mirrorPref)
                .put("customMirror", pref.optString("customMirror", ""))
                .put("siliconflowUrl", SILICONFLOW_URL)
                .put("categories", buildCategories())
                .put("presets", buildPresets())
                .put("localCatalog", getLocalCatalog(ctx))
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
                if (p.has("mirrorPreference")) pref.put("mirrorPreference", p.optString("mirrorPreference", "hf-mirror"));
                if (p.has("customMirror")) pref.put("customMirror", p.optString("customMirror", ""));
                if (p.has("modelScopeEnabled")) pref.put("modelScopeEnabled", p.optBoolean("modelScopeEnabled", true));
                if (p.has("proxyUrl")) pref.put("proxyUrl", p.optString("proxyUrl", ""));
                raw.put("preferences", pref);
                saveRaw(ctx, raw);
                return new JSONObject()
                        .put("preferences", pref)
                        .put("mirrorPreference", pref.optString("mirrorPreference", "hf-mirror"))
                        .put("customMirror", pref.optString("customMirror", ""))
                        .toString();
            }

            case "modelLibrary.upsertChannel":
                return upsertChannel(ctx, p, true).toString();

            case "modelLibrary.deleteChannel": {
                String id = p.optString("id", p.optString("channelId", "")).trim();
                boolean removed = deleteById(ctx, id);
                return new JSONObject().put("deleted", removed).put("removed", removed).put("id", id).toString();
            }

            case "modelLibrary.probeLocal":
                return new JSONObject()
                        .put("discovered", new JSONArray())
                        .put("found", new JSONArray())
                        .put("note", "手机端不扫描桌面本地 Ollama/LM Studio 服务，可在模型库直接拉取轻量本地模型或配置硅基流动/云端渠道")
                        .toString();

            case "modelLibrary.fetchModels":
                return fetchModels(ctx, p).toString();

            case "modelLibrary.testModel":
                return testModel(ctx, p).toString();

            case "modelLibrary.localCatalog":
                return getLocalCatalog(ctx).toString();

            case "modelLibrary.downloads": {
                JSONArray list = new JSONArray();
                for (JSONObject dl : DOWNLOADS.values()) list.put(dl);
                return list.toString();
            }

            case "modelLibrary.downloadLocal": {
                String modelId = p.optString("id", p.optString("modelId", "")).trim();
                String mirror = p.optString("mirror", "hf-mirror").trim();
                String customMirror = p.optString("customMirror", "").trim();
                return startLocalDownload(ctx, modelId, mirror, customMirror).toString();
            }

            case "modelLibrary.deleteLocal": {
                String modelId = p.optString("id", p.optString("modelId", "")).trim();
                return deleteLocalModel(ctx, modelId).toString();
            }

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

    /** 供手机原生 ProviderEditScreen 保存后同步进唯一真源 files/model-library.json。 */
    public static void upsertFromProviderEdit(Context ctx, String id, String displayName, String baseUrl,
                                              String protocol, List<String> models, String newApiKey) {
        if (ctx == null || id == null || id.trim().isEmpty()) return;
        try {
            JSONArray ms = new JSONArray();
            if (models != null) {
                for (String m : models) {
                    if (m != null && !m.trim().isEmpty()) ms.put(classifyModelObject(m.trim(), ""));
                }
            }
            JSONObject req = new JSONObject()
                    .put("id", id.trim())
                    .put("name", displayName == null || displayName.trim().isEmpty() ? id.trim() : displayName.trim())
                    .put("protocol", protocol == null || protocol.trim().isEmpty() ? "openai" : protocol.trim())
                    .put("baseUrl", normalizeBaseUrl(baseUrl))
                    .put("models", ms);
            if (newApiKey != null && !newApiKey.trim().isEmpty()) {
                req.put("apiKey", newApiKey.trim());
            }
            // false = ProviderEditScreen 自己已写 config.json，避免重复写
            upsertChannel(ctx, req, false);
        } catch (Throwable ignored) {}
    }

    public static boolean deleteById(Context ctx, String id) throws Exception {
        if (id == null || id.trim().isEmpty()) return false;
        String cleanId = id.trim();
        boolean removed = false;
        synchronized (LOCK) {
            JSONObject raw = loadRaw(ctx);
            JSONArray chs = raw.optJSONArray("channels");
            JSONArray next = new JSONArray();
            if (chs != null) {
                for (int i = 0; i < chs.length(); i++) {
                    JSONObject item = chs.optJSONObject(i);
                    if (item != null && cleanId.equals(item.optString("id", ""))) {
                        removed = true;
                    } else if (item != null) {
                        next.put(item);
                    }
                }
            }
            raw.put("channels", next);
            if (raw.optJSONObject("vault") != null) raw.optJSONObject("vault").remove(cleanId);
            saveRawLocked(ctx, raw);
            if (removed) {
                try { removeProviderFromLegacyConfig(ctx, cleanId); } catch (Throwable ignored) {}
            }
        }
        return removed;
    }

    private static JSONObject upsertChannel(Context ctx, JSONObject p, boolean syncBackToBotConfig) throws Exception {
        synchronized (LOCK) {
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
            next.put("presetId", p.optString("presetId", p.optString("provider", next.optString("presetId", "custom"))));
            next.put("provider", p.optString("provider", next.optString("provider", next.optString("presetId", "custom"))));
            next.put("protocol", protocol);
            next.put("baseUrl", baseUrl);
            next.put("lanBaseUrl", normalizeBaseUrl(p.optString("lanBaseUrl", next.optString("lanBaseUrl", ""))));
            next.put("kind", p.optString("kind", next.optString("kind", inferChannelKind(next))));
            next.put("enabled", p.optBoolean("enabled", next.optBoolean("enabled", true)));
            next.put("isLocal", "local".equals(next.optString("kind")) || "local-pool".equals(next.optString("kind")));
            next.put("isLoopback", isLoopbackUrl(baseUrl));
            next.put("note", p.optString("note", next.optString("note", "")));
            if (p.has("models") && p.optJSONArray("models") != null) {
                next.put("models", normalizeModelsArray(p.optJSONArray("models")));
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
            saveRawLocked(ctx, raw);

            if (syncBackToBotConfig && !"local-onnx".equals(protocol) && !"local-audio".equals(protocol)) {
                try { syncChannelToLegacyConfig(ctx, next, vault.optString(id, "")); } catch (Throwable ignored) {}
            }
            return sanitizeChannel(next, vault);
        }
    }

    /** 将模型库渠道双向同步回机器人 config.json（保留 providers[] 内已有未知字段）。 */
    private static void syncChannelToLegacyConfig(Context ctx, JSONObject ch, String apiKey) throws Exception {
        File cfgFile = legacyConfigFile(ctx);
        if (!cfgFile.isFile() || cfgFile.length() == 0) return;
        String baseUrl = normalizeBaseUrl(ch.optString("baseUrl", ""));
        if (baseUrl.isEmpty()) return;
        String id = ch.optString("id", "").trim();
        if (id.isEmpty()) return;

        String text = new String(java.nio.file.Files.readAllBytes(cfgFile.toPath()), StandardCharsets.UTF_8);
        JSONObject cfg = new JSONObject(text);
        JSONArray providers = cfg.optJSONArray("providers");
        if (providers == null) {
            providers = new JSONArray();
            cfg.put("providers", providers);
        }
        JSONObject target = null;
        for (int i = 0; i < providers.length(); i++) {
            JSONObject cur = providers.optJSONObject(i);
            if (cur != null && id.equals(cur.optString("id", ""))) {
                target = cur;
                break;
            }
        }
        if (target == null) {
            target = new JSONObject();
            target.put("id", id);
            providers.put(target);
        }
        target.put("displayName", ch.optString("name", id));
        target.put("baseURL", baseUrl);
        target.put("api", "anthropic".equalsIgnoreCase(ch.optString("protocol", "")) ? "anthropic" : "openai");
        JSONArray models = ch.optJSONArray("models");
        JSONArray modelIds = new JSONArray();
        if (models != null) {
            for (int i = 0; i < models.length(); i++) {
                JSONObject m = models.optJSONObject(i);
                if (m != null && !m.optString("id", "").isEmpty()) modelIds.put(m.optString("id"));
            }
        }
        if (modelIds.length() > 0 || target.optJSONArray("models") == null) {
            target.put("models", modelIds);
        }
        if (apiKey != null && !apiKey.trim().isEmpty()) {
            JSONObject keys = cfg.optJSONObject("providerKeys");
            if (keys == null) {
                keys = new JSONObject();
                cfg.put("providerKeys", keys);
            }
            keys.put(id, apiKey.trim());
        }
        File tmp = new File(cfgFile.getParentFile(), cfgFile.getName() + ".mlib.tmp");
        java.nio.file.Files.write(tmp.toPath(), cfg.toString(2).getBytes(StandardCharsets.UTF_8));
        if (!tmp.renameTo(cfgFile)) {
            java.nio.file.Files.write(cfgFile.toPath(), cfg.toString(2).getBytes(StandardCharsets.UTF_8));
            tmp.delete();
        }
        // 同步完渠道与 Key 后在后台轻触发热重载，避免运行中核心继续持旧 Key/地址
        final int port = cfg.optJSONObject("server") != null ? cfg.optJSONObject("server").optInt("port", 41907) : 41907;
        new Thread(() -> {
            try {
                if (com.whaleonebot.ContainerService.botRunning(ctx)) {
                    DashApi.postLocal(port > 0 ? port : 41907, "/api/config/reload", "{}", 5000);
                }
            } catch (Throwable ignored) {}
        }, "mlib-reload-agent").start();
    }

    private static void removeProviderFromLegacyConfig(Context ctx, String id) throws Exception {
        File cfgFile = legacyConfigFile(ctx);
        if (!cfgFile.isFile() || cfgFile.length() == 0) return;
        String text = new String(java.nio.file.Files.readAllBytes(cfgFile.toPath()), StandardCharsets.UTF_8);
        JSONObject cfg = new JSONObject(text);
        JSONArray providers = cfg.optJSONArray("providers");
        if (providers == null) return;
        JSONArray next = new JSONArray();
        boolean changed = false;
        for (int i = 0; i < providers.length(); i++) {
            JSONObject cur = providers.optJSONObject(i);
            if (cur != null && id.equals(cur.optString("id", ""))) {
                changed = true;
            } else if (cur != null) {
                next.put(cur);
            }
        }
        if (!changed) return;
        cfg.put("providers", next);
        if (cfg.optJSONObject("providerKeys") != null) cfg.optJSONObject("providerKeys").remove(id);
        File tmp = new File(cfgFile.getParentFile(), cfgFile.getName() + ".mlib.tmp");
        java.nio.file.Files.write(tmp.toPath(), cfg.toString(2).getBytes(StandardCharsets.UTF_8));
        if (!tmp.renameTo(cfgFile)) {
            java.nio.file.Files.write(cfgFile.toPath(), cfg.toString(2).getBytes(StandardCharsets.UTF_8));
            tmp.delete();
        }
        // 同步完渠道与 Key 后在后台轻触发热重载，避免运行中核心继续持旧 Key/地址
        final int port = cfg.optJSONObject("server") != null ? cfg.optJSONObject("server").optInt("port", 41907) : 41907;
        new Thread(() -> {
            try {
                if (com.whaleonebot.ContainerService.botRunning(ctx)) {
                    DashApi.postLocal(port > 0 ? port : 41907, "/api/config/reload", "{}", 5000);
                }
            } catch (Throwable ignored) {}
        }, "mlib-reload-agent").start();
    }

    /** 自动归集所有本机机器人 config.json 的 providers[] / providerKeys / api / embedding / rerank / tts / asr / imageGen / videoGen。 */
    private static int importFromBotConfigsLocked(Context ctx, JSONObject raw) throws Exception {
        List<File> candidates = new ArrayList<File>();
        File legacy = legacyConfigFile(ctx);
        if (legacy.isFile() && legacy.length() > 0) candidates.add(legacy);
        File botsDir = new File(ctx.getFilesDir(), "rootfs/agent/data/bots");
        if (botsDir.isDirectory()) {
            File[] subs = botsDir.listFiles();
            if (subs != null) {
                for (File sub : subs) {
                    File cf = new File(sub, "config.json");
                    if (cf.isFile() && cf.length() > 0) candidates.add(cf);
                }
            }
        }
        File instDir = new File(ctx.getFilesDir(), "rootfs/opt/whale/instance-data");
        if (instDir.isDirectory()) {
            File[] subs = instDir.listFiles();
            if (subs != null) {
                for (File sub : subs) {
                    File cf = new File(sub, "config.json");
                    if (cf.isFile() && cf.length() > 0) candidates.add(cf);
                }
            }
        }
        JSONArray chs = raw.optJSONArray("channels");
        JSONObject vault = raw.optJSONObject("vault");
        Map<String, JSONObject> byId = new LinkedHashMap<String, JSONObject>();
        Map<String, JSONObject> byBase = new HashMap<String, JSONObject>();
        for (int i = 0; i < chs.length(); i++) {
            JSONObject c = chs.optJSONObject(i);
            if (c == null) continue;
            String cid = c.optString("id", "");
            if (!cid.isEmpty()) byId.put(cid, c);
            String cb = normalizeBaseUrl(c.optString("baseUrl", ""));
            if (!cb.isEmpty()) byBase.put(cb, c);
        }

        int imported = 0;
        for (File cfgFile : candidates) {
            JSONObject cfg;
            try {
                String text = new String(java.nio.file.Files.readAllBytes(cfgFile.toPath()), StandardCharsets.UTF_8);
                cfg = new JSONObject(text);
            } catch (Throwable ignored) { continue; }

            JSONObject pKeys = cfg.optJSONObject("providerKeys");
            JSONArray providers = cfg.optJSONArray("providers");
            if (providers != null) {
                for (int i = 0; i < providers.length(); i++) {
                    JSONObject pv = providers.optJSONObject(i);
                    if (pv == null) continue;
                    String pid = pv.optString("id", "").trim();
                    String base = normalizeBaseUrl(pv.optString("baseURL", pv.optString("baseUrl", "")));
                    if (pid.isEmpty() && base.isEmpty()) continue;
                    if (pid.isEmpty()) pid = "pv-" + Integer.toHexString(base.hashCode());
                    String name = pv.optString("displayName", pv.optString("name", pid)).trim();
                    if (name.isEmpty()) name = pid;
                    String proto = "anthropic".equalsIgnoreCase(pv.optString("api", "")) ? "anthropic" : "openai";
                    JSONArray ms = normalizeModelsArray(pv.optJSONArray("models"));
                    String key = pKeys != null ? pKeys.optString(pid, "") : "";
                    if (mergeImportedChannel(chs, vault, byId, byBase, pid, name, proto, base, key, ms)) {
                        imported++;
                    }
                }
            }

            // 归集独立块：api / embedding / rerank / imageGen / videoGen / tts / asr
            String[][] blocks = new String[][]{
                    {"api", "手机主模型（归集）", "llm"},
                    {"embedding", "向量服务（归集）", "embedding"},
                    {"rerank", "重排服务（归集）", "rerank"},
                    {"imageGen", "图像生成（归集）", "image"},
                    {"videoGen", "视频生成（归集）", "video"},
                    {"tts", "语音合成（归集）", "tts"},
                    {"asr", "语音转写（归集）", "asr"}
            };
            for (String[] spec : blocks) {
                JSONObject blk = cfg.optJSONObject(spec[0]);
                if (blk == null) continue;
                String base = normalizeBaseUrl(blk.optString("baseUrl", blk.optString("baseURL", "")));
                String model = blk.optString("model", "").trim();
                String key = blk.optString("apiKey", "").trim();
                if (base.isEmpty() && model.isEmpty()) continue;
                JSONArray ms = new JSONArray();
                if (!model.isEmpty()) ms.put(classifyModelObject(model, spec[2]));
                String proto = blk.optString("protocol", "openai");
                String cid = blk.optString("provider", "").trim();
                if (cid.isEmpty()) cid = "imp-" + spec[0] + "-" + Integer.toHexString((base + "|" + model).hashCode());
                if (mergeImportedChannel(chs, vault, byId, byBase, cid, spec[1], proto, base, key, ms)) {
                    imported++;
                }
            }
        }
        return imported;
    }

    private static boolean mergeImportedChannel(JSONArray chs, JSONObject vault,
                                                Map<String, JSONObject> byId, Map<String, JSONObject> byBase,
                                                String id, String name, String protocol, String baseUrl,
                                                String apiKey, JSONArray models) throws Exception {
        JSONObject existing = byId.get(id);
        if (existing == null && !baseUrl.isEmpty()) existing = byBase.get(baseUrl);
        if (existing != null) {
            String eid = existing.optString("id", id);
            if (apiKey != null && !apiKey.trim().isEmpty() && vault.optString(eid, "").trim().isEmpty()) {
                vault.put(eid, apiKey.trim());
            }
            JSONArray curModels = normalizeModelsArray(existing.optJSONArray("models"));
            Set<String> seen = new HashSet<String>();
            for (int i = 0; i < curModels.length(); i++) {
                JSONObject m = curModels.optJSONObject(i);
                if (m != null) seen.add(m.optString("id", ""));
            }
            for (int i = 0; i < models.length(); i++) {
                JSONObject m = models.optJSONObject(i);
                if (m != null && !m.optString("id", "").isEmpty() && seen.add(m.optString("id"))) {
                    curModels.put(m);
                }
            }
            existing.put("models", curModels);
            return false;
        }
        JSONObject next = new JSONObject();
        next.put("id", id);
        next.put("name", name);
        next.put("presetId", id);
        next.put("provider", id);
        next.put("protocol", protocol == null || protocol.isEmpty() ? "openai" : protocol);
        next.put("baseUrl", baseUrl);
        next.put("lanBaseUrl", "");
        next.put("kind", inferChannelKind(next));
        next.put("enabled", true);
        next.put("isLocal", "local".equals(next.optString("kind")) || "local-pool".equals(next.optString("kind")));
        next.put("isLoopback", isLoopbackUrl(baseUrl));
        next.put("models", models);
        next.put("updatedAt", System.currentTimeMillis());
        chs.put(next);
        byId.put(id, next);
        if (!baseUrl.isEmpty()) byBase.put(baseUrl, next);
        if (apiKey != null && !apiKey.trim().isEmpty()) {
            vault.put(id, apiKey.trim());
        }
        return true;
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
                    models.put(classifyModelObject(mid, ""));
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

    /** 启动轻量本地模型（向量 / 重排 / 开源 STT / TTS）国内镜像后台流式下载（Q8/Q9）。 */
    public static JSONObject startLocalDownload(final Context ctx, final String modelId, final String mirror, final String customMirror) throws Exception {
        JSONArray catalog = rawLocalCatalog();
        JSONObject found = null;
        for (int i = 0; i < catalog.length(); i++) {
            JSONObject item = catalog.getJSONObject(i);
            if (modelId.equals(item.optString("id", ""))) {
                found = item;
                break;
            }
        }
        if (found == null) throw new IllegalArgumentException("未知本地模型 ID：" + modelId);
        final JSONObject spec = found;
        final String runtime = spec.optString("runtime", "onnx");
        if ("edge-tts".equals(runtime)) {
            registerLocalModelChannel(ctx, spec, "");
            JSONObject done = new JSONObject().put("id", modelId).put("status", "done").put("bytesDone", 0).put("bytesTotal", 0);
            DOWNLOADS.put(modelId, done);
            return new JSONObject().put("ok", true).put("id", modelId).put("status", "done").put("message", "Edge-TTS 为免下载免费服务，已直接启用并注册至模型库");
        }
        if (!ACTIVE_DOWNLOAD_IDS.add(modelId)) {
            return new JSONObject().put("ok", true).put("id", modelId).put("status", "downloading").put("message", "该模型已在下载队列中");
        }
        final JSONArray files = spec.optJSONArray("files");
        final JSONObject state = new JSONObject()
                .put("id", modelId)
                .put("status", "downloading")
                .put("fileIndex", 0)
                .put("fileCount", files.length())
                .put("currentFile", "")
                .put("bytesDone", 0L)
                .put("bytesTotal", 0L);
        DOWNLOADS.put(modelId, state);

        final Context appCtx = ctx.getApplicationContext();
        Thread t = new Thread(() -> {
            try {
                File destDir = new File(modelsRootDir(appCtx), modelId);
                if (!destDir.isDirectory()) destDir.mkdirs();
                for (int i = 0; i < files.length(); i++) {
                    JSONObject fs = files.getJSONObject(i);
                    String rel = fs.getString("rel");
                    state.put("fileIndex", i + 1);
                    state.put("currentFile", rel);
                    String url = buildMirrorUrl(fs, mirror, customMirror);
                    File target = new File(destDir, rel);
                    if (target.getParentFile() != null && !target.getParentFile().isDirectory()) target.getParentFile().mkdirs();
                    downloadFileWithFallback(fs, url, mirror, customMirror, target, state);
                }
                registerLocalModelChannel(appCtx, spec, destDir.getAbsolutePath());
                state.put("status", "done");
                state.put("localPath", destDir.getAbsolutePath());
            } catch (Throwable err) {
                try {
                    state.put("status", "error");
                    state.put("error", err.getMessage() == null ? err.toString() : err.getMessage());
                } catch (Throwable ignored) {}
            } finally {
                ACTIVE_DOWNLOAD_IDS.remove(modelId);
            }
        }, "whale-model-dl-" + modelId);
        t.setDaemon(true);
        t.start();
        return new JSONObject().put("ok", true).put("id", modelId).put("status", "downloading");
    }

    private static String buildMirrorUrl(JSONObject fs, String mirror, String customMirror) {
        String msRepo = fs.optString("msRepo", "");
        String msPath = fs.optString("msPath", "");
        if ("modelscope".equals(mirror) && !msRepo.isEmpty() && !msPath.isEmpty()) {
            return "https://modelscope.cn/models/" + msRepo + "/resolve/master/" + msPath;
        }
        String base;
        if ("huggingface".equals(mirror)) base = "https://huggingface.co";
        else if ("custom".equals(mirror) && customMirror != null && !customMirror.trim().isEmpty()) base = normalizeBaseUrl(customMirror);
        else base = "https://hf-mirror.com";
        return base + "/" + fs.optString("hfRepo", "") + "/resolve/main/" + fs.optString("hfPath", "");
    }

    private static void downloadFileWithFallback(JSONObject fs, String primaryUrl, String mirror, String customMirror,
                                                 File target, JSONObject state) throws Exception {
        List<String> urls = new ArrayList<String>();
        urls.add(primaryUrl);
        String altHfMirror = buildMirrorUrl(fs, "hf-mirror", "");
        if (!urls.contains(altHfMirror)) urls.add(altHfMirror);
        String altMs = buildMirrorUrl(fs, "modelscope", "");
        if (!urls.contains(altMs)) urls.add(altMs);
        String altOfficial = buildMirrorUrl(fs, "huggingface", "");
        if (!urls.contains(altOfficial)) urls.add(altOfficial);

        Exception lastErr = null;
        for (String u : urls) {
            File tmp = new File(target.getParentFile(), target.getName() + ".part");
            try {
                HttpURLConnection conn = (HttpURLConnection) new URL(u).openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(60000);
                conn.setRequestProperty("User-Agent", "WhaleOneBot-Android/1.2");
                int code = conn.getResponseCode();
                if (code >= 300 && code < 400) {
                    String loc = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (loc != null && !loc.isEmpty()) {
                        conn = (HttpURLConnection) new URL(loc).openConnection();
                        conn.setConnectTimeout(15000);
                        conn.setReadTimeout(60000);
                        code = conn.getResponseCode();
                    }
                }
                if (code < 200 || code >= 300) {
                    conn.disconnect();
                    throw new IllegalStateException("HTTP " + code + " (" + u + ")");
                }
                long cl = conn.getContentLengthLong();
                if (cl > 0) state.put("bytesTotal", cl);
                long done = 0;
                try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(tmp)) {
                    byte[] buf = new byte[32768];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        out.write(buf, 0, n);
                        done += n;
                        state.put("bytesDone", done);
                    }
                } finally {
                    conn.disconnect();
                }
                if (!tmp.renameTo(target)) {
                    java.nio.file.Files.copy(tmp.toPath(), target.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                    tmp.delete();
                }
                return;
            } catch (Exception e) {
                if (tmp.exists()) tmp.delete();
                lastErr = e;
            }
        }
        throw lastErr != null ? lastErr : new IllegalStateException("所有镜像源均下载失败");
    }

    private static void registerLocalModelChannel(Context ctx, JSONObject spec, String localPath) throws Exception {
        synchronized (LOCK) {
            JSONObject raw = loadRaw(ctx);
            String runtime = spec.optString("runtime", "onnx");
            boolean isEdge = "edge-tts".equals(runtime);
            String chId = isEdge ? "edge-tts-free" : "local-onnx-models";
            JSONObject ch = findChannel(raw, chId);
            if (ch == null) {
                ch = new JSONObject()
                        .put("id", chId)
                        .put("name", isEdge ? "Edge-TTS（免费神经网络语音）" : "本机轻量本地模型 (ONNX / 语音)")
                        .put("kind", isEdge ? "cloud" : "local")
                        .put("protocol", isEdge ? "edge-tts" : "local-onnx")
                        .put("baseUrl", "")
                        .put("enabled", true)
                        .put("models", new JSONArray());
                raw.optJSONArray("channels").put(ch);
            }
            JSONArray ms = normalizeModelsArray(ch.optJSONArray("models"));
            JSONArray next = new JSONArray();
            String mid = spec.getString("id");
            for (int i = 0; i < ms.length(); i++) {
                JSONObject m = ms.optJSONObject(i);
                if (m != null && !mid.equals(m.optString("id", ""))) next.put(m);
            }
            JSONObject entry = classifyModelObject(mid, spec.optString("subtype", "").isEmpty() ? spec.optString("category") : spec.optString("subtype"));
            entry.put("name", spec.optString("name", mid));
            entry.put("label", spec.optString("name", mid));
            entry.put("runtime", runtime);
            if (localPath != null && !localPath.isEmpty()) entry.put("localPath", localPath);
            next.put(entry);
            ch.put("models", next);
            ch.put("updatedAt", System.currentTimeMillis());
            saveRawLocked(ctx, raw);
        }
    }

    public static JSONObject deleteLocalModel(Context ctx, String modelId) throws Exception {
        File dir = new File(modelsRootDir(ctx), modelId);
        deleteRecursive(dir);
        DOWNLOADS.remove(modelId);
        synchronized (LOCK) {
            JSONObject raw = loadRaw(ctx);
            JSONObject ch = findChannel(raw, "local-onnx-models");
            if (ch != null) {
                JSONArray ms = ch.optJSONArray("models");
                JSONArray next = new JSONArray();
                if (ms != null) {
                    for (int i = 0; i < ms.length(); i++) {
                        JSONObject m = ms.optJSONObject(i);
                        if (m != null && !modelId.equals(m.optString("id", ""))) next.put(m);
                    }
                }
                ch.put("models", next);
                saveRawLocked(ctx, raw);
            }
        }
        return new JSONObject().put("ok", true).put("id", modelId);
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteRecursive(k);
        }
        f.delete();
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
        try { if (!baseUrl.isEmpty()) host = new URL(baseUrl).getHost().toLowerCase(Locale.ROOT); } catch (Throwable ignored) {}

        JSONObject selectedModel = null;
        JSONArray ms = ch.optJSONArray("models");
        if (ms != null) {
            for (int i = 0; i < ms.length(); i++) {
                JSONObject m = ms.optJSONObject(i);
                if (m != null && modelId.equals(m.optString("id", ""))) { selectedModel = m; break; }
            }
        }
        String localPath = selectedModel != null ? selectedModel.optString("localPath", "") : "";
        String runtime = selectedModel != null ? selectedModel.optString("runtime", "") : "";

        JSONObject patch = new JSONObject();
        JSONObject providerEntry = new JSONObject()
                .put("id", channelId)
                .put("displayName", ch.optString("name", channelId))
                .put("name", ch.optString("name", channelId))
                .put("api", "anthropic".equalsIgnoreCase(protocol) ? "anthropic" : "openai")
                .put("protocol", protocol)
                .put("baseURL", baseUrl)
                .put("baseUrl", baseUrl);

        if ("chat".equals(slot)) {
            JSONObject api = new JSONObject().put("protocol", protocol).put("baseUrl", baseUrl).put("model", modelId);
            if (!apiKey.isEmpty()) api.put("apiKey", apiKey);
            patch.put("api", api);
        } else if ("fallback".equals(slot)) {
            JSONObject fb = new JSONObject().put("enabled", true).put("protocol", protocol).put("baseUrl", baseUrl).put("model", modelId);
            if (!apiKey.isEmpty()) fb.put("apiKey", apiKey);
            patch.put("api", new JSONObject().put("fallback", fb));
        } else if ("vision".equals(slot)) {
            JSONObject api = new JSONObject().put("vision", true).put("visionModel", modelId);
            JSONObject vis = new JSONObject().put("enabled", true).put("baseUrl", baseUrl).put("model", modelId);
            if (!apiKey.isEmpty()) vis.put("apiKey", apiKey);
            patch.put("api", api).put("vision", vis);
        } else if ("memory".equals(slot)) {
            patch.put("memory", new JSONObject().put("provider", channelId).put("model", modelId));
            patch.put("providers", new JSONArray().put(providerEntry));
            if (!apiKey.isEmpty()) patch.put("providerKeys", new JSONObject().put(channelId, apiKey));
        } else if ("embedding".equals(slot)) {
            boolean isLocal = "local-onnx".equals(protocol) || !localPath.isEmpty();
            JSONObject emb = new JSONObject().put("enabled", true).put("mode", isLocal ? "local-onnx" : "api").put("model", modelId);
            if (isLocal) emb.put("localPath", localPath);
            else { emb.put("baseUrl", baseUrl); if (!apiKey.isEmpty()) emb.put("apiKey", apiKey); }
            patch.put("embedding", emb);
            if (!isLocal) {
                patch.put("memory", new JSONObject().put("embeddingProvider", channelId).put("embeddingModel", modelId));
                patch.put("providers", new JSONArray().put(providerEntry));
                if (!apiKey.isEmpty()) patch.put("providerKeys", new JSONObject().put(channelId, apiKey));
            }
        } else if ("rerank".equals(slot)) {
            boolean isLocal = "local-onnx".equals(protocol) || !localPath.isEmpty();
            JSONObject rr = new JSONObject().put("enabled", true).put("mode", isLocal ? "local-onnx" : "api").put("model", modelId);
            if (isLocal) rr.put("localPath", localPath);
            else { rr.put("baseUrl", baseUrl); if (!apiKey.isEmpty()) rr.put("apiKey", apiKey); }
            patch.put("rerank", rr);
        } else if ("image".equals(slot)) {
            JSONObject img = new JSONObject().put("enabled", true).put("baseUrl", baseUrl).put("model", modelId);
            if (!apiKey.isEmpty()) { img.put("apiKey", apiKey); if (!host.isEmpty()) img.put("apiKeyHost", host); }
            patch.put("imageGen", img);
        } else if ("video".equals(slot)) {
            JSONObject vid = new JSONObject().put("enabled", true).put("adapter", "auto").put("baseUrl", baseUrl).put("model", modelId);
            if (!apiKey.isEmpty()) { vid.put("apiKey", apiKey); if (!host.isEmpty()) vid.put("apiKeyHost", host); }
            patch.put("videoGen", vid);
        } else if ("tts".equals(slot)) {
            JSONObject tts = new JSONObject().put("enabled", true);
            if ("edge-tts".equals(protocol) || "edge-tts".equals(runtime)) {
                tts.put("provider", "edge-tts").put("voice", modelId.contains("Neural") ? modelId : "zh-CN-XiaoxiaoNeural");
            } else if ("sherpa-onnx".equals(runtime) || "kokoro-onnx".equals(runtime)) {
                tts.put("provider", runtime).put("localModelPath", localPath).put("model", modelId);
            } else {
                tts.put("baseUrl", baseUrl).put("model", modelId);
                if (!apiKey.isEmpty()) tts.put("apiKey", apiKey);
            }
            patch.put("tts", tts);
        } else if ("asr".equals(slot)) {
            JSONObject asr = new JSONObject().put("enabled", true);
            if ("whisper.cpp".equals(runtime)) {
                asr.put("provider", "local").put("localModelPath", localPath).put("model", modelId);
            } else if ("sherpa-onnx".equals(runtime)) {
                asr.put("provider", "sherpa-onnx").put("localModelPath", localPath).put("model", modelId);
            } else {
                asr.put("provider", "openai").put("baseUrl", baseUrl).put("model", modelId);
                if (!apiKey.isEmpty()) asr.put("apiKey", apiKey);
            }
            patch.put("asr", asr);
        }
        return patch;
    }

    private static JSONObject migrateFromBot(Context ctx) throws Exception {
        synchronized (LOCK) {
            JSONObject raw = loadRaw(ctx);
            int imported = importFromBotConfigsLocked(ctx, raw);
            raw.put("autoMigratedAt", System.currentTimeMillis());
            saveRawLocked(ctx, raw);
            return new JSONObject().put("imported", imported).put("library", getLibraryView(ctx));
        }
    }

    private static JSONObject exportSync(Context ctx, JSONObject p) throws Exception {
        boolean includeKeys = p.optBoolean("includeKeys", true);
        boolean skipLoopback = p.optBoolean("skipLoopback", false);
        String replaceHost = p.optString("loopbackReplacementHost", "").trim();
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
        JSONArray skippedLoopback = new JSONArray();
        for (int i = 0; i < chs.length(); i++) {
            JSONObject ch = chs.optJSONObject(i);
            if (ch == null) continue;
            if ("local-onnx".equals(ch.optString("protocol", ""))) continue;
            String id = ch.optString("id", "");
            if (!wantIds.isEmpty() && !wantIds.contains(id)) continue;
            String base = ch.optString("baseUrl", "");
            String lanBase = ch.optString("lanBaseUrl", "").trim();
            JSONObject copy = new JSONObject(ch.toString());
            copy.put("models", normalizeModelsArray(copy.optJSONArray("models")));
            if (isLoopbackUrl(base)) {
                if (!lanBase.isEmpty()) {
                    copy.put("baseUrl", lanBase);
                } else if (!replaceHost.isEmpty()) {
                    copy.put("baseUrl", rewriteLoopbackHost(base, replaceHost));
                } else if (skipLoopback) {
                    skippedLoopback.put(ch.optString("name", id));
                    continue;
                }
            }
            if (includeKeys && vault != null && vault.has(id)) {
                copy.put("apiKey", vault.optString(id, ""));
            } else {
                copy.remove("apiKey");
            }
            outChs.put(copy);
        }
        return new JSONObject()
                .put("schemaVersion", 2)
                .put("exportedAt", System.currentTimeMillis())
                .put("includeKeys", includeKeys)
                .put("channels", outChs)
                .put("skippedLoopback", skippedLoopback)
                .put("preferences", raw.optJSONObject("preferences"));
    }

    private static JSONObject applySync(Context ctx, JSONObject p) throws Exception {
        JSONObject payload = p.optJSONObject("payload") != null ? p.optJSONObject("payload") : p;
        String mode = p.optString("mode", "merge");
        boolean includeKeys = p.optBoolean("includeKeys", true);
        JSONArray incoming = payload.optJSONArray("channels");
        int added = 0;
        int updated = 0;
        synchronized (LOCK) {
            JSONObject raw = loadRaw(ctx);
            Set<String> existingIds = new HashSet<String>();
            if ("replace".equals(mode)) {
                raw.put("channels", new JSONArray());
                raw.put("vault", new JSONObject());
                saveRawLocked(ctx, raw);
            } else {
                JSONArray chs = raw.optJSONArray("channels");
                if (chs != null) {
                    for (int i = 0; i < chs.length(); i++) {
                        JSONObject c = chs.optJSONObject(i);
                        if (c != null) existingIds.add(c.optString("id", ""));
                    }
                }
            }
            if (incoming != null) {
                for (int i = 0; i < incoming.length(); i++) {
                    JSONObject ch = incoming.optJSONObject(i);
                    if (ch == null) continue;
                    String cid = ch.optString("id", "").trim();
                    boolean existed = !cid.isEmpty() && existingIds.contains(cid);
                    JSONObject req = new JSONObject(ch.toString());
                    if (!includeKeys) req.remove("apiKey");
                    upsertChannel(ctx, req, true);
                    if (existed) updated++;
                    else added++;
                }
            }
        }
        return new JSONObject()
                .put("added", added)
                .put("updated", updated)
                .put("applied", added + updated)
                .put("skippedLoopback", payload.optJSONArray("skippedLoopback") != null ? payload.optJSONArray("skippedLoopback") : new JSONArray())
                .put("mode", mode)
                .put("library", getLibraryView(ctx));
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
