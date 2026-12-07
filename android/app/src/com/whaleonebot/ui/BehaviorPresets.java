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
                    "starter-safe",
                    "纯新手安全起步",
                    "新号必选",
                    "前 48~72h 冷启动安全垫：仅回 @/私聊、全局 5/分·60/时、关主动/表情包/群管与空间互动、每日预算 ¥5。",
                    "{"
                            + "\"behaviorPreset\":\"starter-safe\","
                            + "\"runtime\":{\"mode\":\"active\",\"paused\":false},"
                            + "\"store\":{\"contextSliderPos\":0,\"contextTier\":1,\"randomPercent\":0,\"unifiedTier\":true},"
                            + "\"groupDefaults\":{\"replySliderPos\":0,\"randomPercent\":0,\"mentionCooldownSec\":90,\"pokeCooldownSec\":120,\"replyCooldownSec\":0,\"proactiveEnabled\":false},"
                            + "\"privateChat\":{\"enabled\":true,\"replyMode\":\"always\",\"directWakeDelayMs\":600,\"cooldownSec\":5,\"replyCooldownSec\":5,\"maxBubbles\":2,\"proactiveEnabled\":false,\"autoReadReceipt\":true},"
                            + "\"send\":{\"minGapMs\":1800,\"maxGapMs\":4200,\"byLengthMs\":25,\"maxPerMinute\":4,\"maxPerHour\":50,\"globalMaxPerMinute\":5,\"globalMaxPerHour\":60,\"minimumWriteIntervalMs\":1200,\"writeJitterMaxMs\":1400,\"maxWritePaceWaitMs\":30000,\"lightStateMaxPerGroup5Min\":6,\"typingIndicator\":true},"
                            + "\"antiRisk\":{\"enabled\":true,\"coldStartHours\":72,\"highRiskWriteMinGapMs\":5000,\"highRiskDailyCap\":5,\"autoReadReceipt\":{\"enabled\":true,\"silentAbsorbProb\":0.2},\"sleepPresence\":{\"enabled\":true}},"
                            + "\"pacing\":{\"enabled\":false,\"scope\":\"group\",\"instantOnMention\":true,\"defaultWakeMinutes\":20,\"minWakeMinutes\":5,\"maxSilenceMinutes\":45},"
                            + "\"humanize\":{\"enabled\":true,\"preset\":\"natural\",\"shape\":{\"enabled\":true,\"maxBubbles\":2,\"maxChars\":90},\"memeUse\":{\"level\":\"off\"}},"
                            + "\"proactive\":{\"enabled\":false,\"probability\":0,\"dailyCapPerChat\":1,\"groupEnabled\":false,\"privateEnabled\":false,\"followUpEnabled\":false,\"selfWakeEnabled\":false,\"careEnabled\":false,\"interestShareEnabled\":false},"
                            + "\"groupDynamics\":{\"enabled\":false,\"reactionOnlyEnabled\":false,\"reactionOnlyChance\":0,\"backchannelEnabled\":false,\"backchannelChance\":0},"
                            + "\"sticker\":{\"enabled\":false,\"autoCollect\":false,\"encourage\":0,\"promptMaxStickers\":0,\"minMatchScore\":0.4},"
                            + "\"messageTypes\":{\"images\":true,\"videoFrames\":false,\"expandForward\":false},"
                            + "\"memory\":{\"consolidateEnabled\":false,\"visibility\":{\"mode\":\"perChat\",\"hidePrivateInGroup\":true}},"
                            + "\"workingMemory\":{\"hidePrivateInGroup\":true},"
                            + "\"livingMemory\":{\"enabled\":false,\"mode\":\"shadow\",\"shadowSemantic\":false,\"allowPrivate\":true,\"allowGlobal\":false},"
                            + "\"moodEngine\":{\"enabled\":false,\"affectParticipation\":false},"
                            + "\"intimacy\":{\"scoring\":{\"enabled\":false}},"
                            + "\"moderation\":{\"enabled\":false,\"actions\":{\"ban\":false,\"kick\":false,\"recall\":false,\"admin\":false}},"
                            + "\"webSearch\":{\"enabled\":false,\"provider\":\"free\"},"
                            + "\"api\":{\"budget\":{\"enabled\":true,\"dailyYuan\":5,\"onExceed\":\"degrade\",\"notify\":true}},"
                            + "\"admin\":{\"sendErrorsToAdmin\":false},"
                            + "\"groupDigest\":{\"enabled\":false},"
                            + "\"dailyMoments\":{\"enabled\":false},"
                            + "\"qzoneInteractions\":{\"enabled\":false}"
                            + "}",
                    true
            ),
            new Preset(
                    "quiet-tool",
                    "安静问答工具助手",
                    "省 Token",
                    "仅被 @/私聊整段清晰回复，不插话不刷梗；全局 8/分·120/时，开免费联网搜索，适合技术/学习群。",
                    "{"
                            + "\"behaviorPreset\":\"quiet-tool\","
                            + "\"runtime\":{\"mode\":\"active\",\"paused\":false},"
                            + "\"store\":{\"contextSliderPos\":0,\"contextTier\":1,\"randomPercent\":0,\"unifiedTier\":false},"
                            + "\"groupDefaults\":{\"replySliderPos\":0,\"randomPercent\":0,\"mentionCooldownSec\":20,\"pokeCooldownSec\":60,\"replyCooldownSec\":0,\"proactiveEnabled\":false},"
                            + "\"privateChat\":{\"enabled\":true,\"replyMode\":\"always\",\"directWakeDelayMs\":300,\"cooldownSec\":2,\"replyCooldownSec\":2,\"maxBubbles\":1,\"proactiveEnabled\":false,\"autoReadReceipt\":true},"
                            + "\"send\":{\"minGapMs\":1000,\"maxGapMs\":2200,\"byLengthMs\":15,\"maxPerMinute\":6,\"maxPerHour\":90,\"globalMaxPerMinute\":8,\"globalMaxPerHour\":120,\"minimumWriteIntervalMs\":900,\"writeJitterMaxMs\":1000,\"maxWritePaceWaitMs\":30000,\"lightStateMaxPerGroup5Min\":8,\"typingIndicator\":true},"
                            + "\"antiRisk\":{\"enabled\":true,\"coldStartHours\":48,\"highRiskWriteMinGapMs\":3500,\"highRiskDailyCap\":10,\"autoReadReceipt\":{\"enabled\":true,\"silentAbsorbProb\":0.25},\"sleepPresence\":{\"enabled\":true}},"
                            + "\"pacing\":{\"enabled\":false,\"scope\":\"group\",\"instantOnMention\":true,\"defaultWakeMinutes\":20,\"minWakeMinutes\":5,\"maxSilenceMinutes\":45},"
                            + "\"humanize\":{\"enabled\":false,\"preset\":\"quiet\",\"shape\":{\"enabled\":false,\"maxBubbles\":1,\"maxChars\":500},\"memeUse\":{\"level\":\"off\"}},"
                            + "\"proactive\":{\"enabled\":false,\"probability\":0,\"dailyCapPerChat\":1,\"groupEnabled\":false,\"privateEnabled\":false,\"followUpEnabled\":false,\"selfWakeEnabled\":false,\"careEnabled\":false,\"interestShareEnabled\":false},"
                            + "\"groupDynamics\":{\"enabled\":true,\"reactionOnlyEnabled\":false,\"reactionOnlyChance\":0,\"backchannelEnabled\":false,\"backchannelChance\":0},"
                            + "\"sticker\":{\"enabled\":false,\"autoCollect\":false,\"encourage\":0,\"promptMaxStickers\":0,\"minMatchScore\":0.4},"
                            + "\"messageTypes\":{\"images\":true,\"videoFrames\":false,\"expandForward\":true},"
                            + "\"memory\":{\"consolidateEnabled\":true,\"visibility\":{\"mode\":\"perChat\",\"hidePrivateInGroup\":true}},"
                            + "\"workingMemory\":{\"hidePrivateInGroup\":true},"
                            + "\"livingMemory\":{\"enabled\":false,\"mode\":\"shadow\",\"shadowSemantic\":false,\"allowPrivate\":true,\"allowGlobal\":false},"
                            + "\"moodEngine\":{\"enabled\":false,\"affectParticipation\":false},"
                            + "\"intimacy\":{\"scoring\":{\"enabled\":false}},"
                            + "\"moderation\":{\"enabled\":false,\"actions\":{\"ban\":false,\"kick\":false,\"recall\":false,\"admin\":false}},"
                            + "\"webSearch\":{\"enabled\":true,\"provider\":\"free\"},"
                            + "\"api\":{\"budget\":{\"enabled\":true,\"dailyYuan\":10,\"onExceed\":\"degrade\",\"notify\":true}},"
                            + "\"admin\":{\"sendErrorsToAdmin\":false},"
                            + "\"groupDigest\":{\"enabled\":false},"
                            + "\"dailyMoments\":{\"enabled\":false},"
                            + "\"qzoneInteractions\":{\"enabled\":false}"
                            + "}",
                    true
            ),
            new Preset(
                    "daily-balanced",
                    "日常轻量群友（推荐主力）",
                    "推荐",
                    "5% 自然接话、3 气泡短句、全局 10/分·180/时（单群 6/分·80/时）、完整记忆+私聊不穿群、情绪与免费搜索全开。",
                    "{"
                            + "\"behaviorPreset\":\"daily-balanced\","
                            + "\"runtime\":{\"mode\":\"active\",\"paused\":false},"
                            + "\"store\":{\"contextSliderPos\":5,\"contextTier\":3,\"randomPercent\":5,\"unifiedTier\":false},"
                            + "\"groupDefaults\":{\"replySliderPos\":5,\"randomPercent\":5,\"mentionCooldownSec\":60,\"pokeCooldownSec\":60,\"replyCooldownSec\":0,\"proactiveEnabled\":true},"
                            + "\"privateChat\":{\"enabled\":true,\"replyMode\":\"always\",\"directWakeDelayMs\":300,\"cooldownSec\":0,\"replyCooldownSec\":0,\"maxBubbles\":3,\"proactiveEnabled\":false,\"autoReadReceipt\":true},"
                            + "\"send\":{\"minGapMs\":1100,\"maxGapMs\":3200,\"byLengthMs\":20,\"maxPerMinute\":6,\"maxPerHour\":80,\"globalMaxPerMinute\":10,\"globalMaxPerHour\":180,\"minimumWriteIntervalMs\":850,\"writeJitterMaxMs\":950,\"maxWritePaceWaitMs\":30000,\"lightStateMaxPerGroup5Min\":12,\"typingIndicator\":true},"
                            + "\"antiRisk\":{\"enabled\":true,\"coldStartHours\":48,\"highRiskWriteMinGapMs\":3000,\"highRiskDailyCap\":15,\"autoReadReceipt\":{\"enabled\":true,\"silentAbsorbProb\":0.35},\"sleepPresence\":{\"enabled\":true}},"
                            + "\"pacing\":{\"enabled\":false,\"scope\":\"group\",\"instantOnMention\":true,\"defaultWakeMinutes\":20,\"minWakeMinutes\":5,\"maxSilenceMinutes\":45},"
                            + "\"humanize\":{\"enabled\":true,\"preset\":\"active\",\"shape\":{\"enabled\":true,\"maxBubbles\":3,\"maxChars\":60},\"memeUse\":{\"level\":\"normal\"}},"
                            + "\"proactive\":{\"enabled\":true,\"probability\":0.15,\"dailyCapPerChat\":1,\"minGroupIntimacy\":45,\"groupEnabled\":true,\"privateEnabled\":false,\"followUpEnabled\":true,\"selfWakeEnabled\":true,\"careEnabled\":true,\"interestShareEnabled\":false},"
                            + "\"groupDynamics\":{\"enabled\":true,\"reactionOnlyEnabled\":true,\"reactionOnlyChance\":20,\"backchannelEnabled\":true,\"backchannelChance\":15},"
                            + "\"sticker\":{\"enabled\":true,\"autoCollect\":true,\"encourage\":1,\"promptMaxStickers\":8,\"minMatchScore\":0.35},"
                            + "\"messageTypes\":{\"images\":true,\"videoFrames\":true,\"expandForward\":true},"
                            + "\"memory\":{\"consolidateEnabled\":true,\"visibility\":{\"mode\":\"global\",\"hidePrivateInGroup\":true}},"
                            + "\"workingMemory\":{\"hidePrivateInGroup\":true},"
                            + "\"livingMemory\":{\"enabled\":true,\"mode\":\"active\",\"shadowSemantic\":false,\"allowPrivate\":true,\"allowGlobal\":true},"
                            + "\"moodEngine\":{\"enabled\":true,\"affectParticipation\":true},"
                            + "\"intimacy\":{\"scoring\":{\"enabled\":true}},"
                            + "\"moderation\":{\"enabled\":false,\"actions\":{\"ban\":false,\"kick\":false,\"recall\":false,\"admin\":false}},"
                            + "\"webSearch\":{\"enabled\":true,\"provider\":\"free\"},"
                            + "\"api\":{\"budget\":{\"enabled\":true,\"dailyYuan\":15,\"onExceed\":\"degrade\",\"notify\":true}},"
                            + "\"admin\":{\"sendErrorsToAdmin\":false},"
                            + "\"groupDigest\":{\"enabled\":false},"
                            + "\"dailyMoments\":{\"enabled\":false},"
                            + "\"qzoneInteractions\":{\"enabled\":false}"
                            + "}",
                    true
            ),
            new Preset(
                    "companion-rich",
                    "熟人深度陪伴",
                    "高活跃",
                    "12% 随机接话、4 气泡短句、全局 10/分·240/时（单群 8/分·120/时）、开熟人牵挂与完整记忆/表情包，适合熟人小群。",
                    "{"
                            + "\"behaviorPreset\":\"companion-rich\","
                            + "\"runtime\":{\"mode\":\"active\",\"paused\":false},"
                            + "\"store\":{\"contextSliderPos\":12,\"contextTier\":3,\"randomPercent\":12,\"unifiedTier\":false},"
                            + "\"groupDefaults\":{\"replySliderPos\":12,\"randomPercent\":12,\"mentionCooldownSec\":20,\"pokeCooldownSec\":45,\"replyCooldownSec\":0,\"proactiveEnabled\":true},"
                            + "\"privateChat\":{\"enabled\":true,\"replyMode\":\"always\",\"directWakeDelayMs\":300,\"cooldownSec\":0,\"replyCooldownSec\":0,\"maxBubbles\":4,\"proactiveEnabled\":true,\"autoReadReceipt\":true},"
                            + "\"send\":{\"minGapMs\":900,\"maxGapMs\":2600,\"byLengthMs\":18,\"maxPerMinute\":8,\"maxPerHour\":120,\"globalMaxPerMinute\":10,\"globalMaxPerHour\":240,\"minimumWriteIntervalMs\":850,\"writeJitterMaxMs\":950,\"maxWritePaceWaitMs\":30000,\"lightStateMaxPerGroup5Min\":12,\"typingIndicator\":true},"
                            + "\"antiRisk\":{\"enabled\":true,\"coldStartHours\":48,\"highRiskWriteMinGapMs\":3000,\"highRiskDailyCap\":15,\"autoReadReceipt\":{\"enabled\":true,\"silentAbsorbProb\":0.4},\"sleepPresence\":{\"enabled\":true}},"
                            + "\"pacing\":{\"enabled\":false,\"scope\":\"group\",\"instantOnMention\":true,\"defaultWakeMinutes\":20,\"minWakeMinutes\":5,\"maxSilenceMinutes\":45},"
                            + "\"humanize\":{\"enabled\":true,\"preset\":\"companion\",\"shape\":{\"enabled\":true,\"maxBubbles\":4,\"maxChars\":55},\"memeUse\":{\"level\":\"heavy\"}},"
                            + "\"proactive\":{\"enabled\":true,\"probability\":0.25,\"dailyCapPerChat\":2,\"minGroupIntimacy\":30,\"groupEnabled\":true,\"privateEnabled\":true,\"followUpEnabled\":true,\"selfWakeEnabled\":true,\"careEnabled\":true,\"interestShareEnabled\":true},"
                            + "\"groupDynamics\":{\"enabled\":true,\"reactionOnlyEnabled\":true,\"reactionOnlyChance\":30,\"backchannelEnabled\":true,\"backchannelChance\":20},"
                            + "\"sticker\":{\"enabled\":true,\"autoCollect\":true,\"encourage\":2,\"promptMaxStickers\":12,\"minMatchScore\":0.3},"
                            + "\"messageTypes\":{\"images\":true,\"videoFrames\":true,\"expandForward\":true},"
                            + "\"memory\":{\"consolidateEnabled\":true,\"visibility\":{\"mode\":\"global\",\"hidePrivateInGroup\":true}},"
                            + "\"workingMemory\":{\"hidePrivateInGroup\":true},"
                            + "\"livingMemory\":{\"enabled\":true,\"mode\":\"active\",\"shadowSemantic\":false,\"allowPrivate\":true,\"allowGlobal\":true},"
                            + "\"moodEngine\":{\"enabled\":true,\"affectParticipation\":true},"
                            + "\"intimacy\":{\"scoring\":{\"enabled\":true}},"
                            + "\"moderation\":{\"enabled\":false,\"actions\":{\"ban\":false,\"kick\":false,\"recall\":false,\"admin\":false}},"
                            + "\"webSearch\":{\"enabled\":true,\"provider\":\"free\"},"
                            + "\"api\":{\"budget\":{\"enabled\":true,\"dailyYuan\":25,\"onExceed\":\"degrade\",\"notify\":true}},"
                            + "\"admin\":{\"sendErrorsToAdmin\":false},"
                            + "\"groupDigest\":{\"enabled\":false},"
                            + "\"dailyMoments\":{\"enabled\":false},"
                            + "\"qzoneInteractions\":{\"enabled\":false}"
                            + "}",
                    true
            ),
            new Preset(
                    "multi-group-pro",
                    "多群大群进阶运营",
                    "千人大群",
                    "专为多个 2000 人大群与几百人大群打造：全局 15/分·360/时、单群 8/分·100/时、自主节奏错峰与大群状态写限频。",
                    "{"
                            + "\"behaviorPreset\":\"multi-group-pro\","
                            + "\"runtime\":{\"mode\":\"active\",\"paused\":false},"
                            + "\"store\":{\"contextSliderPos\":8,\"contextTier\":3,\"randomPercent\":8,\"unifiedTier\":false},"
                            + "\"groupDefaults\":{\"replySliderPos\":8,\"randomPercent\":8,\"mentionCooldownSec\":30,\"pokeCooldownSec\":60,\"replyCooldownSec\":0,\"proactiveEnabled\":true},"
                            + "\"privateChat\":{\"enabled\":true,\"replyMode\":\"always\",\"directWakeDelayMs\":300,\"cooldownSec\":2,\"replyCooldownSec\":2,\"maxBubbles\":3,\"proactiveEnabled\":false,\"autoReadReceipt\":true},"
                            + "\"send\":{\"minGapMs\":950,\"maxGapMs\":2800,\"byLengthMs\":18,\"maxPerMinute\":8,\"maxPerHour\":100,\"globalMaxPerMinute\":15,\"globalMaxPerHour\":360,\"minimumWriteIntervalMs\":850,\"writeJitterMaxMs\":1100,\"maxWritePaceWaitMs\":45000,\"lightStateMaxPerGroup5Min\":10,\"typingIndicator\":true},"
                            + "\"antiRisk\":{\"enabled\":true,\"coldStartHours\":48,\"highRiskWriteMinGapMs\":4000,\"highRiskDailyCap\":15,\"autoReadReceipt\":{\"enabled\":true,\"silentAbsorbProb\":0.3},\"sleepPresence\":{\"enabled\":true}},"
                            + "\"pacing\":{\"enabled\":true,\"scope\":\"group\",\"instantOnMention\":true,\"defaultWakeMinutes\":15,\"minWakeMinutes\":5,\"maxSilenceMinutes\":45},"
                            + "\"humanize\":{\"enabled\":true,\"preset\":\"active\",\"shape\":{\"enabled\":true,\"maxBubbles\":3,\"maxChars\":65},\"memeUse\":{\"level\":\"normal\"}},"
                            + "\"proactive\":{\"enabled\":true,\"probability\":0.2,\"dailyCapPerChat\":1,\"minGroupIntimacy\":45,\"groupEnabled\":true,\"privateEnabled\":false,\"followUpEnabled\":false,\"selfWakeEnabled\":true,\"careEnabled\":true,\"interestShareEnabled\":true},"
                            + "\"groupDynamics\":{\"enabled\":true,\"reactionOnlyEnabled\":true,\"reactionOnlyChance\":20,\"backchannelEnabled\":true,\"backchannelChance\":15},"
                            + "\"sticker\":{\"enabled\":true,\"autoCollect\":true,\"encourage\":1,\"promptMaxStickers\":10,\"minMatchScore\":0.35},"
                            + "\"messageTypes\":{\"images\":true,\"videoFrames\":true,\"expandForward\":true},"
                            + "\"memory\":{\"consolidateEnabled\":true,\"visibility\":{\"mode\":\"global\",\"hidePrivateInGroup\":true}},"
                            + "\"workingMemory\":{\"hidePrivateInGroup\":true},"
                            + "\"livingMemory\":{\"enabled\":true,\"mode\":\"active\",\"shadowSemantic\":false,\"allowPrivate\":true,\"allowGlobal\":true},"
                            + "\"moodEngine\":{\"enabled\":true,\"affectParticipation\":true},"
                            + "\"intimacy\":{\"scoring\":{\"enabled\":true}},"
                            + "\"moderation\":{\"enabled\":false,\"actions\":{\"ban\":false,\"kick\":false,\"recall\":false,\"admin\":false}},"
                            + "\"webSearch\":{\"enabled\":true,\"provider\":\"free\"},"
                            + "\"api\":{\"budget\":{\"enabled\":true,\"dailyYuan\":40,\"onExceed\":\"degrade\",\"notify\":true}},"
                            + "\"admin\":{\"sendErrorsToAdmin\":false},"
                            + "\"groupDigest\":{\"enabled\":false},"
                            + "\"dailyMoments\":{\"enabled\":false},"
                            + "\"qzoneInteractions\":{\"enabled\":false}"
                            + "}",
                    true
            )
    };

    private static final String[] SAFE_EXPORT_TOP_KEYS = new String[] {
            "runtime", "store", "groupDefaults", "privateChat", "send", "antiRisk", "pacing",
            "humanize", "proactive", "groupDynamics", "sticker", "messageTypes", "moodEngine",
            "memoryCognition", "workingMemory", "livingMemory", "intimacy",
            "conversation", "groupGame", "reminders", "webSearch"
    };

    private BehaviorPresets() {}

    static String resolveAlias(String id) {
        if (id == null) return "daily-balanced";
        String s = id.trim();
        if ("minimal-safe".equals(s)) return "starter-safe";
        if ("quiet-assistant".equals(s)) return "quiet-tool";
        if ("daily-friend".equals(s)) return "daily-balanced";
        if ("active-companion".equals(s)) return "companion-rich";
        return s.isEmpty() ? "daily-balanced" : s;
    }

    static Preset findBuiltin(String id) {
        String key = resolveAlias(id);
        for (Preset p : BUILTIN) {
            if (p.id.equals(key)) return p;
        }
        return BUILTIN[2]; // 默认返回第 3 档日常轻量群友
    }

    static String activePresetName(Object configRoot) {
        String id = ModelsScreen.U.s(BotConfigJson.get(configRoot, "behaviorPreset")).trim();
        if (id.isEmpty()) return BUILTIN[2].name;
        String key = resolveAlias(id);
        for (Preset p : BUILTIN) {
            if (p.id.equals(key)) return p.name;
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
