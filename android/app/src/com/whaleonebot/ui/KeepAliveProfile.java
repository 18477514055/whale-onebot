package com.whaleonebot.ui;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * [layer: shell-android] 保活中心三档全局模式与精准调配纯逻辑契约（零 Android / org.json 依赖，可独立单测）。
 *
 * <p>与容器侧 {@code android/health/keepalive-config.mjs} 严格同源对齐：
 * <ul>
 *   <li>{@link #MODE_OFF}（关闭）：关闭一切自动化手段，全面交给人工；只读观测照常工作；</li>
 *   <li>{@link #MODE_LIMITED}（有限，默认）：启动/更新自动复用快登态（失败即转人工不刷码）、
 *       系统闹钟保活（每日熔断）、零常态发包探活、仅对严格硬假死执行克制三阶恢复；</li>
 *   <li>{@link #MODE_FULL}（全面）：当前策略待打磨，对用户彻底锁定不可启用（任何入参均降回 limited）。</li>
 * </ul>
 */
public final class KeepAliveProfile {

    public static final String MODE_OFF = "off";
    public static final String MODE_LIMITED = "limited";
    public static final String MODE_FULL = "full";
    public static final boolean FULL_MODE_LOCKED = true;

    public final String mode;
    public final boolean migratedFromV1;
    public final boolean fullModeRejected;

    // 精准调配参数（均带严格安全上下限）
    public final boolean autoStartOnBoot;
    public final boolean watchdogEnabled;
    public final int watchdogFusePerDay;
    public final boolean networkRecoveryWake;

    public final String probeMode;         // "passive" | "interval"
    public final int probeIntervalSec;     // 60..3600
    public final int msfDownHoldSec;       // 60..600 (有限默认 180)
    public final int inboundSilenceSec;    // 60..3600 (有限默认 180)
    public final int heartbeatFreezeSec;   // 30..600 (有限默认 180)
    public final int silenceThresholdMin;  // 10..360 (默认 60)
    public final int maxGentleAttempts;    // 1..5 (有限默认 1)
    public final int reloginMaxPerDay;     // 固定 1
    public final int reloginCooldownMin;   // 60..10080 (默认 1440 = 24h)
    public final boolean notifyAroundClock;

    public KeepAliveProfile(
            String mode, boolean migratedFromV1, boolean fullModeRejected,
            boolean autoStartOnBoot, boolean watchdogEnabled, int watchdogFusePerDay,
            boolean networkRecoveryWake, String probeMode, int probeIntervalSec,
            int msfDownHoldSec, int inboundSilenceSec, int heartbeatFreezeSec,
            int silenceThresholdMin, int maxGentleAttempts, int reloginCooldownMin,
            boolean notifyAroundClock) {
        String normMode = normalizeModeRaw(mode);
        this.fullModeRejected = fullModeRejected || (MODE_FULL.equalsIgnoreCase(safeTrim(mode)) && FULL_MODE_LOCKED);
        this.mode = normMode;
        this.migratedFromV1 = migratedFromV1;
        this.autoStartOnBoot = autoStartOnBoot;
        this.watchdogEnabled = watchdogEnabled;
        this.watchdogFusePerDay = clamp(watchdogFusePerDay, 1, 20);
        this.networkRecoveryWake = networkRecoveryWake;
        this.probeMode = "interval".equalsIgnoreCase(safeTrim(probeMode)) ? "interval" : "passive";
        this.probeIntervalSec = clamp(probeIntervalSec, 60, 3600);
        this.msfDownHoldSec = clamp(msfDownHoldSec, 60, 600);
        this.inboundSilenceSec = clamp(inboundSilenceSec, 60, 3600);
        this.heartbeatFreezeSec = clamp(heartbeatFreezeSec, 30, 600);
        this.silenceThresholdMin = clamp(silenceThresholdMin, 10, 360);
        this.maxGentleAttempts = clamp(maxGentleAttempts, 1, 5);
        this.reloginMaxPerDay = 1; // 硬锁定 1 次/24h
        this.reloginCooldownMin = clamp(reloginCooldownMin, 60, 10080);
        this.notifyAroundClock = notifyAroundClock;
    }

    /** 有限模式标准默认档。 */
    public static KeepAliveProfile limitedDefaults() {
        return new KeepAliveProfile(
                MODE_LIMITED, false, false,
                true, true, 5, false,
                "passive", 300, 180, 180, 180,
                60, 1, 1440, true);
    }

    public boolean isOff() { return MODE_OFF.equals(mode); }
    public boolean isLimited() { return MODE_LIMITED.equals(mode); }

    /** 生效门禁：关闭模式下全部自动化手段一律关闭，零漏闸。 */
    public boolean effectiveAutoStartOnBoot() { return !isOff() && autoStartOnBoot; }
    public boolean effectiveWatchdogEnabled() { return !isOff() && watchdogEnabled; }
    public boolean effectiveNetworkRecoveryWake() { return !isOff() && networkRecoveryWake; }
    public boolean effectiveHardFreezeRecovery() { return !isOff(); }

    public long silenceThresholdMs() { return silenceThresholdMin * 60_000L; }
    public long heartbeatFreezeMs() { return heartbeatFreezeSec * 1000L; }
    public long msfDownHoldMs() { return msfDownHoldSec * 1000L; }
    public long inboundSilenceMs() { return inboundSilenceSec * 1000L; }
    public long reloginCooldownMs() { return reloginCooldownMin * 60_000L; }

    /** 当前有限模式下，用户是否偏离了有限默认参数（用于显示「有限（已微调）」徽标）。 */
    public boolean isCustomizedFromLimited() {
        if (!isLimited()) return false;
        KeepAliveProfile d = limitedDefaults();
        return autoStartOnBoot != d.autoStartOnBoot
                || watchdogEnabled != d.watchdogEnabled
                || watchdogFusePerDay != d.watchdogFusePerDay
                || networkRecoveryWake != d.networkRecoveryWake
                || !probeMode.equals(d.probeMode)
                || probeIntervalSec != d.probeIntervalSec
                || msfDownHoldSec != d.msfDownHoldSec
                || inboundSilenceSec != d.inboundSilenceSec
                || heartbeatFreezeSec != d.heartbeatFreezeSec
                || silenceThresholdMin != d.silenceThresholdMin
                || maxGentleAttempts != d.maxGentleAttempts
                || reloginCooldownMin != d.reloginCooldownMin
                || notifyAroundClock != d.notifyAroundClock;
    }

    public String modeDisplayTitle() {
        if (isOff()) return "关闭（全交人工）";
        return isCustomizedFromLimited() ? "有限（已微调）" : "有限（推荐默认）";
    }

    public KeepAliveProfile withMode(String nextMode) {
        String target = normalizeModeRaw(nextMode);
        boolean rejected = MODE_FULL.equalsIgnoreCase(safeTrim(nextMode)) && FULL_MODE_LOCKED;
        return new KeepAliveProfile(
                target, false, rejected,
                autoStartOnBoot, watchdogEnabled, watchdogFusePerDay,
                networkRecoveryWake, probeMode, probeIntervalSec,
                msfDownHoldSec, inboundSilenceSec, heartbeatFreezeSec,
                silenceThresholdMin, maxGentleAttempts, reloginCooldownMin,
                notifyAroundClock);
    }

    public KeepAliveProfile withAutoStartOnBoot(boolean v) {
        return new KeepAliveProfile(mode, false, false, v, watchdogEnabled, watchdogFusePerDay,
                networkRecoveryWake, probeMode, probeIntervalSec, msfDownHoldSec, inboundSilenceSec,
                heartbeatFreezeSec, silenceThresholdMin, maxGentleAttempts, reloginCooldownMin, notifyAroundClock);
    }

    public KeepAliveProfile withWatchdogEnabled(boolean v) {
        return new KeepAliveProfile(mode, false, false, autoStartOnBoot, v, watchdogFusePerDay,
                networkRecoveryWake, probeMode, probeIntervalSec, msfDownHoldSec, inboundSilenceSec,
                heartbeatFreezeSec, silenceThresholdMin, maxGentleAttempts, reloginCooldownMin, notifyAroundClock);
    }

    public KeepAliveProfile withWatchdogFusePerDay(int v) {
        return new KeepAliveProfile(mode, false, false, autoStartOnBoot, watchdogEnabled, v,
                networkRecoveryWake, probeMode, probeIntervalSec, msfDownHoldSec, inboundSilenceSec,
                heartbeatFreezeSec, silenceThresholdMin, maxGentleAttempts, reloginCooldownMin, notifyAroundClock);
    }

    public KeepAliveProfile withNetworkRecoveryWake(boolean v) {
        return new KeepAliveProfile(mode, false, false, autoStartOnBoot, watchdogEnabled, watchdogFusePerDay,
                v, probeMode, probeIntervalSec, msfDownHoldSec, inboundSilenceSec,
                heartbeatFreezeSec, silenceThresholdMin, maxGentleAttempts, reloginCooldownMin, notifyAroundClock);
    }

    public KeepAliveProfile withHeartbeatFreezeSec(int v) {
        return new KeepAliveProfile(mode, false, false, autoStartOnBoot, watchdogEnabled, watchdogFusePerDay,
                networkRecoveryWake, probeMode, probeIntervalSec, msfDownHoldSec, inboundSilenceSec,
                v, silenceThresholdMin, maxGentleAttempts, reloginCooldownMin, notifyAroundClock);
    }

    public KeepAliveProfile withMsfDownHoldSec(int v) {
        return new KeepAliveProfile(mode, false, false, autoStartOnBoot, watchdogEnabled, watchdogFusePerDay,
                networkRecoveryWake, probeMode, probeIntervalSec, v, inboundSilenceSec,
                heartbeatFreezeSec, silenceThresholdMin, maxGentleAttempts, reloginCooldownMin, notifyAroundClock);
    }

    public KeepAliveProfile withInboundSilenceSec(int v) {
        return new KeepAliveProfile(mode, false, false, autoStartOnBoot, watchdogEnabled, watchdogFusePerDay,
                networkRecoveryWake, probeMode, probeIntervalSec, msfDownHoldSec, v,
                heartbeatFreezeSec, silenceThresholdMin, maxGentleAttempts, reloginCooldownMin, notifyAroundClock);
    }

    public KeepAliveProfile withSilenceThresholdMin(int v) {
        return new KeepAliveProfile(mode, false, false, autoStartOnBoot, watchdogEnabled, watchdogFusePerDay,
                networkRecoveryWake, probeMode, probeIntervalSec, msfDownHoldSec, inboundSilenceSec,
                heartbeatFreezeSec, v, maxGentleAttempts, reloginCooldownMin, notifyAroundClock);
    }

    public KeepAliveProfile withMaxGentleAttempts(int v) {
        return new KeepAliveProfile(mode, false, false, autoStartOnBoot, watchdogEnabled, watchdogFusePerDay,
                networkRecoveryWake, probeMode, probeIntervalSec, msfDownHoldSec, inboundSilenceSec,
                heartbeatFreezeSec, silenceThresholdMin, v, reloginCooldownMin, notifyAroundClock);
    }

    public KeepAliveProfile withProbeMode(String v) {
        return new KeepAliveProfile(mode, false, false, autoStartOnBoot, watchdogEnabled, watchdogFusePerDay,
                networkRecoveryWake, v, probeIntervalSec, msfDownHoldSec, inboundSilenceSec,
                heartbeatFreezeSec, silenceThresholdMin, maxGentleAttempts, reloginCooldownMin, notifyAroundClock);
    }

    public KeepAliveProfile withNotifyAroundClock(boolean v) {
        return new KeepAliveProfile(mode, false, false, autoStartOnBoot, watchdogEnabled, watchdogFusePerDay,
                networkRecoveryWake, probeMode, probeIntervalSec, msfDownHoldSec, inboundSilenceSec,
                heartbeatFreezeSec, silenceThresholdMin, maxGentleAttempts, reloginCooldownMin, v);
    }

    /**
     * 解析磁盘 health-config.json（纯 Java BotConfigJson，不依赖 Android/org.json）。
     * <p>旧版 v1（缺少 keepaliveMode）自动迁移到 {@link #MODE_LIMITED}，保留原有静默阈值与 keepalive 字段。
     */
    public static KeepAliveProfile fromJson(String rawJson) {
        KeepAliveProfile d = limitedDefaults();
        if (rawJson == null || rawJson.trim().isEmpty()) return d;
        try {
            Object doc = BotConfigJson.parse(rawJson);
            if (!BotConfigJson.isObject(doc)) return d;

            String rawMode = str(doc, "keepaliveMode");
            if (rawMode.isEmpty()) rawMode = str(doc, "keepalive.system.keepaliveMode");
            boolean migrated = rawMode.isEmpty();
            String effMode = migrated ? MODE_LIMITED : normalizeModeRaw(rawMode);
            boolean rejected = MODE_FULL.equalsIgnoreCase(rawMode) && FULL_MODE_LOCKED;

            long silMs = num(doc, "silenceThresholdMs",
                    num(doc, "keepalive.halfDead.outboundSilenceMs", d.silenceThresholdMs()));
            int silMin = (int) Math.round(silMs / 60_000.0);

            boolean autoStart = bool(doc, "keepalive.system.autoStartOnBoot", d.autoStartOnBoot);
            boolean wdOn = bool(doc, "keepalive.system.watchdogEnabled", d.watchdogEnabled);
            int wdFuse = (int) num(doc, "keepalive.system.watchdogFusePerDay", d.watchdogFusePerDay);
            boolean netWake = bool(doc, "keepalive.system.networkRecoveryWake", d.networkRecoveryWake);
            boolean notifyAll = bool(doc, "keepalive.system.notifyAroundClock", d.notifyAroundClock);

            String pMode = str(doc, "keepalive.probe.mode");
            if (pMode.isEmpty()) pMode = d.probeMode;
            int pIntSec = (int) Math.round(num(doc, "keepalive.probe.intervalMs", d.probeIntervalSec * 1000L) / 1000.0);

            int msfSec = (int) Math.round(num(doc, "keepalive.judge.msfDownHoldMs", d.msfDownHoldSec * 1000L) / 1000.0);
            int inbSec = (int) Math.round(num(doc, "keepalive.judge.inboundSilenceMs", d.inboundSilenceSec * 1000L) / 1000.0);
            int frzSec = (int) Math.round(num(doc, "keepalive.halfDead.heartbeatFreezeMs", d.heartbeatFreezeSec * 1000L) / 1000.0);
            int gentle = (int) num(doc, "keepalive.halfDead.maxGentleAttempts", d.maxGentleAttempts);
            int coolMin = (int) Math.round(num(doc, "keepalive.relogin.cooldownMs", d.reloginCooldownMs()) / 60_000.0);

            return new KeepAliveProfile(
                    effMode, migrated, rejected,
                    autoStart, wdOn, wdFuse, netWake,
                    pMode, pIntSec, msfSec, inbSec, frzSec,
                    silMin, gentle, coolMin, notifyAll);
        } catch (Throwable ignored) {
            return d;
        }
    }

    /** 无损合并写入 health-config.json（保留未知扩展键，同步写齐 v2 顶层与嵌套 keepalive 对象）。 */
    public String toMergedJson(String existingJson) {
        Object doc;
        try {
            Object parsed = (existingJson != null && !existingJson.trim().isEmpty())
                    ? BotConfigJson.parse(existingJson) : null;
            doc = BotConfigJson.isObject(parsed) ? parsed : new LinkedHashMap<String, Object>();
        } catch (Throwable ignored) {
            doc = new LinkedHashMap<String, Object>();
        }
        BotConfigJson.set(doc, "v", new BotConfigJson.Num("2"));
        BotConfigJson.set(doc, "keepaliveMode", mode);
        BotConfigJson.set(doc, "selfHealEnabled", Boolean.valueOf(!isOff()));
        BotConfigJson.set(doc, "silenceThresholdMs", new BotConfigJson.Num(Long.toString(silenceThresholdMs())));
        BotConfigJson.set(doc, "updatedAt", new BotConfigJson.Num(Long.toString(System.currentTimeMillis())));

        BotConfigJson.set(doc, "keepalive.probe.mode", probeMode);
        BotConfigJson.set(doc, "keepalive.probe.intervalMs", new BotConfigJson.Num(Long.toString(probeIntervalSec * 1000L)));
        if (BotConfigJson.get(doc, "keepalive.probe.msfDownIntervalMs") == BotConfigJson.MISSING) {
            BotConfigJson.set(doc, "keepalive.probe.msfDownIntervalMs", new BotConfigJson.Num("60000"));
        }

        BotConfigJson.set(doc, "keepalive.judge.msfDownHoldMs", new BotConfigJson.Num(Long.toString(msfDownHoldMs())));
        BotConfigJson.set(doc, "keepalive.judge.inboundSilenceMs", new BotConfigJson.Num(Long.toString(inboundSilenceMs())));
        if (BotConfigJson.get(doc, "keepalive.judge.inboundSuspectMs") == BotConfigJson.MISSING) {
            BotConfigJson.set(doc, "keepalive.judge.inboundSuspectMs", new BotConfigJson.Num("3600000"));
        }
        BotConfigJson.set(doc, "keepalive.judge.requireEvidence", new BotConfigJson.Num("3"));

        BotConfigJson.set(doc, "keepalive.relogin.maxPerDay", new BotConfigJson.Num("1"));
        BotConfigJson.set(doc, "keepalive.relogin.cooldownMs", new BotConfigJson.Num(Long.toString(reloginCooldownMs())));

        BotConfigJson.set(doc, "keepalive.halfDead.outboundSilenceMs", new BotConfigJson.Num(Long.toString(silenceThresholdMs())));
        BotConfigJson.set(doc, "keepalive.halfDead.heartbeatFreezeMs", new BotConfigJson.Num(Long.toString(heartbeatFreezeMs())));
        BotConfigJson.set(doc, "keepalive.halfDead.maxGentleAttempts", new BotConfigJson.Num(Integer.toString(maxGentleAttempts)));

        BotConfigJson.set(doc, "keepalive.system.keepaliveMode", mode);
        BotConfigJson.set(doc, "keepalive.system.selfHealEnabled", Boolean.valueOf(!isOff()));
        BotConfigJson.set(doc, "keepalive.system.autoStartOnBoot", Boolean.valueOf(autoStartOnBoot));
        BotConfigJson.set(doc, "keepalive.system.watchdogEnabled", Boolean.valueOf(watchdogEnabled));
        BotConfigJson.set(doc, "keepalive.system.watchdogFusePerDay", new BotConfigJson.Num(Integer.toString(watchdogFusePerDay)));
        BotConfigJson.set(doc, "keepalive.system.networkRecoveryWake", Boolean.valueOf(networkRecoveryWake));
        BotConfigJson.set(doc, "keepalive.system.notifyAroundClock", Boolean.valueOf(notifyAroundClock));

        return BotConfigJson.write(doc);
    }

    private static String str(Object doc, String path) {
        Object v = BotConfigJson.get(doc, path);
        return (v instanceof String) ? ((String) v).trim() : "";
    }

    private static boolean bool(Object doc, String path, boolean def) {
        Object v = BotConfigJson.get(doc, path);
        return (v instanceof Boolean) ? ((Boolean) v).booleanValue() : def;
    }

    private static long num(Object doc, String path, long def) {
        Object v = BotConfigJson.get(doc, path);
        if (v instanceof BotConfigJson.Num) return ((BotConfigJson.Num) v).asLong();
        if (v instanceof Number) return ((Number) v).longValue();
        return def;
    }

    private static String normalizeModeRaw(String raw) {
        String s = safeTrim(raw).toLowerCase();
        if (MODE_OFF.equals(s)) return MODE_OFF;
        if (MODE_LIMITED.equals(s)) return MODE_LIMITED;
        return MODE_LIMITED;
    }

    private static String safeTrim(String s) { return s == null ? "" : s.trim(); }
    private static int clamp(int v, int min, int max) { return Math.max(min, Math.min(max, v)); }
}
