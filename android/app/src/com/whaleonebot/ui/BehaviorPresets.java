package com.whaleonebot.ui;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * [layer: shell-android] 机器人行为场景预设（与 runtime-core/behavior-presets.mjs 同源口径）。
 *
 * <p>默认预设「日常群友（默认）」1:1 对齐默认推荐与真机验证过的日常配置；
 * 切换/导入预设严格只覆写行为参数，绝不触碰 API Key、渠道、白名单/黑名单、人设、管理员库或 MCP。
 */
final class BehaviorPresets {

    static final class Preset {
        final String id;
        final String name;
        final String badge;
        final String summary;
        final String patchJson;
        final boolean builtin;

        Preset(String id, String name, String badge, String summary, String patchJson, boolean builtin) {
            this.id = id;
            this.name = name;
            this.badge = badge;
            this.summary = summary;
            this.patchJson = patchJson;
            this.builtin = builtin;
        }
    }

    static final Preset[] BUILTIN = new Preset[] {
            new Preset(
                    "daily-friend",
                    "日常群友（默认）",
                    "推荐",
                    "平时安静潜水，被 @ 立刻自然回复，偶尔 5% 顺嘴搭话；记忆、情绪、表情包、防风控与免密搜索全开。",
                    "{"
                            + "\"behaviorPreset\":\"daily-friend\","
                            + "\"runtime\":{\"mode\":\"active\"},"
                            + "\"store\":{\"contextSliderPos\":5,\"contextTier\":3,\"randomPercent\":5,\"unifiedTier\":false},"
                            + "\"groupDefaults\":{\"randomPercent\":5,\"mentionCooldownSec\":60,\"pokeCooldownSec\":60,\"replyCooldownSec\":0},"
                            + "\"privateChat\":{\"enabled\":true,\"replyCooldownSec\":0,\"proactiveEnabled\":false,\"allowVoice\":true,\"allowImage\":true,\"maxMessagesPerRun\":3},"
                            + "\"send\":{\"minGapMs\":1000,\"maxGapMs\":3000,\"byLengthMs\":20,\"maxPerMinute\":10,\"maxPerHour\":1000,\"globalMaxPerMinute\":10,\"globalMaxPerHour\":1000,\"minimumWriteIntervalMs\":850,\"writeJitterMaxMs\":950,\"maxWritePaceWaitMs\":30000,\"queueWhenLimited\":true,\"maxQueueWaitMs\":50000,\"typingIndicator\":true},"
                            + "\"antiRisk\":{\"enabled\":true,\"coldStartHours\":48,\"highRiskWriteMinGapMs\":3000,\"highRiskDailyCap\":20},"
                            + "\"humanize\":{\"enabled\":true,\"preset\":\"active\",\"respectPersonaCard\":true,\"shape\":{\"enabled\":true,\"maxBubbles\":3,\"maxChars\":60},\"memeUse\":{\"level\":\"heavy\"}},"
                            + "\"proactive\":{\"enabled\":true,\"probability\":0.2,\"dailyCapPerChat\":1,\"groupEnabled\":true,\"privateEnabled\":false},"
                            + "\"sticker\":{\"enabled\":true,\"autoCollect\":true,\"encourage\":2},"
                            + "\"moodEngine\":{\"enabled\":true,\"perChat\":true,\"affectParticipation\":true},"
                            + "\"livingMemory\":{\"enabled\":true,\"mode\":\"active\",\"shadowWrite\":true,\"injectPrivate\":true,\"injectGlobal\":true},"
                            + "\"webSearch\":{\"enabled\":true,\"provider\":\"free\"},"
                            + "\"admin\":{\"sendErrorsToAdmin\":false}"
                            + "}",
                    true
            ),
            new Preset(
                    "quiet-assistant",
                    "安静助手",
                    "克制",
                    "几乎不主动插话（随机插话 0%），仅在被 @ 或私聊时响应；关闭主动发帖与群游戏，适合工作群/技术群。",
                    "{"
                            + "\"behaviorPreset\":\"quiet-assistant\","
                            + "\"runtime\":{\"mode\":\"active\"},"
                            + "\"store\":{\"contextSliderPos\":0,\"contextTier\":1,\"randomPercent\":0,\"unifiedTier\":true},"
                            + "\"groupDefaults\":{\"randomPercent\":0,\"mentionCooldownSec\":30,\"pokeCooldownSec\":120,\"replyCooldownSec\":0},"
                            + "\"privateChat\":{\"enabled\":true,\"replyCooldownSec\":0,\"proactiveEnabled\":false,\"allowVoice\":false,\"allowImage\":true,\"maxMessagesPerRun\":2},"
                            + "\"send\":{\"maxPerMinute\":8,\"maxPerHour\":300,\"globalMaxPerMinute\":10,\"globalMaxPerHour\":500,\"minimumWriteIntervalMs\":850,\"writeJitterMaxMs\":950,\"maxWritePaceWaitMs\":30000},"
                            + "\"humanize\":{\"enabled\":true,\"preset\":\"calm\",\"shape\":{\"enabled\":true,\"maxBubbles\":2,\"maxChars\":120},\"memeUse\":{\"level\":\"light\"}},"
                            + "\"proactive\":{\"enabled\":false,\"probability\":0,\"dailyCapPerChat\":0,\"groupEnabled\":false,\"privateEnabled\":false},"
                            + "\"sticker\":{\"enabled\":true,\"autoCollect\":false,\"encourage\":0},"
                            + "\"moodEngine\":{\"enabled\":false,\"affectParticipation\":false},"
                            + "\"livingMemory\":{\"enabled\":true,\"mode\":\"active\",\"shadowWrite\":true,\"injectPrivate\":true,\"injectGlobal\":true},"
                            + "\"webSearch\":{\"enabled\":true,\"provider\":\"free\"},"
                            + "\"admin\":{\"sendErrorsToAdmin\":false}"
                            + "}",
                    true
            ),
            new Preset(
                    "active-companion",
                    "活跃群宠",
                    "热闹",
                    "更积极地参与群聊（随机搭话 18%）、主动关心群友、爱发表情包与接梗，适合熟人吹水小群。",
                    "{"
                            + "\"behaviorPreset\":\"active-companion\","
                            + "\"runtime\":{\"mode\":\"active\"},"
                            + "\"store\":{\"contextSliderPos\":18,\"contextTier\":3,\"randomPercent\":18,\"unifiedTier\":false},"
                            + "\"groupDefaults\":{\"randomPercent\":18,\"mentionCooldownSec\":20,\"pokeCooldownSec\":30,\"replyCooldownSec\":0},"
                            + "\"privateChat\":{\"enabled\":true,\"replyCooldownSec\":0,\"proactiveEnabled\":true,\"allowVoice\":true,\"allowImage\":true,\"maxMessagesPerRun\":4},"
                            + "\"send\":{\"maxPerMinute\":10,\"maxPerHour\":1000,\"globalMaxPerMinute\":10,\"globalMaxPerHour\":1000,\"minimumWriteIntervalMs\":850,\"writeJitterMaxMs\":950,\"maxWritePaceWaitMs\":30000},"
                            + "\"humanize\":{\"enabled\":true,\"preset\":\"active\",\"shape\":{\"enabled\":true,\"maxBubbles\":4,\"maxChars\":50},\"memeUse\":{\"level\":\"heavy\"}},"
                            + "\"proactive\":{\"enabled\":true,\"probability\":0.35,\"dailyCapPerChat\":3,\"groupEnabled\":true,\"privateEnabled\":true},"
                            + "\"sticker\":{\"enabled\":true,\"autoCollect\":true,\"encourage\":3},"
                            + "\"moodEngine\":{\"enabled\":true,\"perChat\":true,\"affectParticipation\":true},"
                            + "\"livingMemory\":{\"enabled\":true,\"mode\":\"active\",\"shadowWrite\":true,\"injectPrivate\":true,\"injectGlobal\":true},"
                            + "\"webSearch\":{\"enabled\":true,\"provider\":\"free\"},"
                            + "\"admin\":{\"sendErrorsToAdmin\":false}"
                            + "}",
                    true
            ),
            new Preset(
                    "minimal-safe",
                    "极简省流",
                    "低耗",
                    "只保留最基础 @ 对话，关闭主动发言、表情包自动收集、情绪与深度长期记忆，极省 Token 与流量。",
                    "{"
                            + "\"behaviorPreset\":\"minimal-safe\","
                            + "\"runtime\":{\"mode\":\"active\"},"
                            + "\"store\":{\"contextSliderPos\":0,\"contextTier\":1,\"randomPercent\":0,\"unifiedTier\":true},"
                            + "\"groupDefaults\":{\"randomPercent\":0,\"mentionCooldownSec\":60,\"pokeCooldownSec\":120,\"replyCooldownSec\":0},"
                            + "\"privateChat\":{\"enabled\":true,\"replyCooldownSec\":5,\"proactiveEnabled\":false,\"allowVoice\":false,\"allowImage\":false,\"maxMessagesPerRun\":1},"
                            + "\"send\":{\"maxPerMinute\":6,\"maxPerHour\":120,\"globalMaxPerMinute\":8,\"globalMaxPerHour\":200,\"minimumWriteIntervalMs\":1000,\"writeJitterMaxMs\":1000,\"maxWritePaceWaitMs\":30000},"
                            + "\"humanize\":{\"enabled\":false,\"preset\":\"off\"},"
                            + "\"proactive\":{\"enabled\":false,\"probability\":0,\"dailyCapPerChat\":0},"
                            + "\"sticker\":{\"enabled\":false,\"autoCollect\":false,\"encourage\":0},"
                            + "\"moodEngine\":{\"enabled\":false,\"affectParticipation\":false},"
                            + "\"livingMemory\":{\"enabled\":false,\"mode\":\"off\",\"shadowWrite\":false,\"injectPrivate\":false,\"injectGlobal\":false},"
                            + "\"webSearch\":{\"enabled\":false,\"provider\":\"free\"},"
                            + "\"admin\":{\"sendErrorsToAdmin\":false}"
                            + "}",
                    true
            )
    };

    private static final String[] SAFE_EXPORT_TOP_KEYS = new String[] {
            "runtime", "store", "groupDefaults", "privateChat", "send", "antiRisk",
            "humanize", "proactive", "groupDynamics", "sticker", "moodEngine",
            "memoryCognition", "workingMemory", "livingMemory", "intimacy",
            "conversation", "groupGame", "reminders", "webSearch"
    };

    private BehaviorPresets() {}

    static Preset findBuiltin(String id) {
        if (id == null) return BUILTIN[0];
        for (Preset p : BUILTIN) {
            if (p.id.equals(id)) return p;
        }
        return BUILTIN[0];
    }

    static String activePresetName(Object configRoot) {
        String id = ModelsScreen.U.s(BotConfigJson.get(configRoot, "behaviorPreset")).trim();
        if (id.isEmpty()) return BUILTIN[0].name;
        for (Preset p : BUILTIN) {
            if (p.id.equals(id)) return p.name;
        }
        List<Preset> custom = readCustomPresets(configRoot);
        for (Preset p : custom) {
            if (p.id.equals(id)) return p.name + "（自定义）";
        }
        return id;
    }

    static List<Preset> readCustomPresets(Object configRoot) {
        List<Preset> out = new ArrayList<Preset>();
        List<Object> arr = BotConfigJson.asArray(BotConfigJson.get(configRoot, "customBehaviorPresets"));
        if (arr == null) return out;
        for (int i = 0; i < arr.size(); i++) {
            Map<String, Object> m = BotConfigJson.asObject(arr.get(i));
            if (m == null) continue;
            String id = ModelsScreen.U.s(m.get("id")).trim();
            String name = ModelsScreen.U.s(m.get("name")).trim();
            if (id.isEmpty() || name.isEmpty()) continue;
            Object patch = m.get("patch");
            if (!(patch instanceof Map)) continue;
            String summary = ModelsScreen.U.s(m.get("summary")).trim();
            out.add(new Preset(id, name, "自定义",
                    summary.isEmpty() ? "用户保存的行为预设" : summary,
                    BotConfigJson.write(patch), false));
        }
        return out;
    }

    /** 把预设补丁安全合并到配置树（深度合并非密钥项，完整保留 API Key / 渠道 / 白名单 / 人设）。 */
    @SuppressWarnings("unchecked")
    static Object applyPatch(Object configRoot, String presetId, String patchJson) {
        Object copy = (configRoot instanceof Map) ? BotConfigJson.deepCopy(configRoot) : new LinkedHashMap<String, Object>();
        if (!(copy instanceof Map)) copy = new LinkedHashMap<String, Object>();
        Map<String, Object> target = (Map<String, Object>) copy;
        Object patchObj = BotConfigJson.parse(patchJson);
        if (patchObj instanceof Map) {
            deepMergeSafe(target, (Map<String, Object>) patchObj, "");
        }
        if (presetId != null && !presetId.trim().isEmpty()) {
            target.put("behaviorPreset", presetId.trim());
        }
        return target;
    }

    /** 从当前配置抽出脱敏后的可导出预设 JSON（绝不含 API Key、白名单、QQ 号、渠道凭据）。 */
    static String exportCurrentSanitized(Object configRoot, String name) {
        Map<String, Object> patch = extractSafePatch(configRoot);
        Map<String, Object> doc = new LinkedHashMap<String, Object>();
        doc.put("format", "whale-behavior-preset-v1");
        doc.put("name", (name == null || name.trim().isEmpty()) ? "自定义行为预设" : name.trim());
        doc.put("summary", "从当前机器人配置导出的脱敏行为预设（不含密钥与白名单）");
        doc.put("patch", patch);
        return BotConfigJson.write(doc);
    }

    static Map<String, Object> extractSafePatch(Object configRoot) {
        Map<String, Object> patch = new LinkedHashMap<String, Object>();
        Map<String, Object> root = BotConfigJson.asObject(configRoot);
        if (root == null) return patch;
        for (String key : SAFE_EXPORT_TOP_KEYS) {
            if (!root.containsKey(key)) continue;
            Object val = BotConfigJson.deepCopy(root.get(key));
            if (val instanceof Map) stripSecrets((Map<?, ?>) val, key);
            patch.put(key, val);
        }
        return patch;
    }

    /** 解析外部导入的预设 JSON（自动剔除任何密钥/白名单字段，防止误覆盖）。 */
    @SuppressWarnings("unchecked")
    static Preset parseImported(String rawJson) {
        Object parsed = BotConfigJson.parse(rawJson);
        Map<String, Object> obj = BotConfigJson.asObject(parsed);
        if (obj == null) throw new IllegalArgumentException("JSON 根节点必须是对象");
        String name = ModelsScreen.U.s(obj.get("name")).trim();
        if (name.isEmpty()) name = "导入的预设";
        String summary = ModelsScreen.U.s(obj.get("summary")).trim();
        Map<String, Object> rawPatch = BotConfigJson.asObject(obj.get("patch"));
        if (rawPatch == null) rawPatch = obj;
        Map<String, Object> cleanPatch = new LinkedHashMap<String, Object>();
        for (String key : SAFE_EXPORT_TOP_KEYS) {
            if (!rawPatch.containsKey(key)) continue;
            Object val = BotConfigJson.deepCopy(rawPatch.get(key));
            if (val instanceof Map) stripSecrets((Map<?, ?>) val, key);
            cleanPatch.put(key, val);
        }
        if (cleanPatch.isEmpty()) throw new IllegalArgumentException("未在 JSON 中找到可导入的行为参数");
        String id = "custom-" + Long.toString(System.currentTimeMillis(), 36);
        return new Preset(id, name, "导入",
                summary.isEmpty() ? "外部导入的行为预设" : summary,
                BotConfigJson.write(cleanPatch), false);
    }

    @SuppressWarnings("unchecked")
    private static void deepMergeSafe(Map<String, Object> dst, Map<String, Object> src, String prefix) {
        for (Map.Entry<String, Object> e : src.entrySet()) {
            String k = e.getKey();
            if (k == null) continue;
            String path = prefix.isEmpty() ? k : (prefix + "." + k);
            if (BotConfigJson.isSecret(path) || "providers".equals(k) || "providerKeys".equals(k)
                    || "allow".equals(k) || "deny".equals(k) || "persona".equals(k)
                    || "customPersonas".equals(k) || "personaPerChat".equals(k)
                    || "onebot".equals(k) || "server".equals(k) || "mcp".equals(k)) {
                continue;
            }
            Object v = e.getValue();
            if (v instanceof Map && dst.get(k) instanceof Map) {
                deepMergeSafe((Map<String, Object>) dst.get(k), (Map<String, Object>) v, path);
            } else {
                dst.put(k, BotConfigJson.deepCopy(v));
            }
        }
    }

    private static void stripSecrets(Map<?, ?> map, String prefix) {
        List<Object> remove = new ArrayList<Object>();
        for (Map.Entry<?, ?> e : map.entrySet()) {
            String k = String.valueOf(e.getKey());
            String path = prefix.isEmpty() ? k : (prefix + "." + k);
            String low = k.toLowerCase(java.util.Locale.ROOT);
            if (BotConfigJson.isSecret(path) || low.contains("key") || low.contains("token")
                    || low.contains("secret") || low.contains("cookie") || low.contains("password")
                    || "groupSliderPos".equals(k) || "groupMentionCooldownSec".equals(k)
                    || "groupPokeCooldownSec".equals(k) || "groupModes".equals(k)) {
                remove.add(e.getKey());
            } else if (e.getValue() instanceof Map) {
                stripSecrets((Map<?, ?>) e.getValue(), path);
            }
        }
        for (Object k : remove) map.remove(k);
    }
}
