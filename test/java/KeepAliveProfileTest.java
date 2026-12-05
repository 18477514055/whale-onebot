import com.whaleonebot.ui.KeepAliveProfile;

/**
 * 纯 Java 逻辑断言（零 Android / org.json 依赖）：
 * 三档全局保活模式（off / limited / full）、老版 v1 迁移、无损合并与微调识别。
 * 三档都不自动发起 QQ 登录；全面已开放但必须由用户主动选择。
 */
public final class KeepAliveProfileTest {
    private static int checks = 0;

    private static void eq(Object a, Object b, String msg) {
        if (a == null ? b != null : !a.equals(b)) {
            throw new AssertionError(msg + " expected=" + b + " actual=" + a);
        }
        checks++;
    }

    private static void ok(boolean cond, String msg) {
        if (!cond) throw new AssertionError(msg);
        checks++;
    }

    public static void main(String[] args) {
        // 1. 空配置默认进入 limited 且未微调
        KeepAliveProfile d = KeepAliveProfile.fromJson("");
        eq(d.mode, KeepAliveProfile.MODE_LIMITED, "默认模式必须为 limited");
        ok(d.effectiveAutoStartOnBoot(), "默认 limited 开启启动复用快登");
        ok(d.effectiveWatchdogEnabled(), "默认 limited 开启闹钟拉活");
        ok(!d.effectiveNetworkRecoveryWake(), "默认 limited 关闭网络切换轻同步");
        eq(d.heartbeatFreezeSec, 180, "默认硬冻结门槛 180s");
        eq(d.msfDownHoldSec, 180, "默认 MSF 断链门槛 180s");
        eq(d.inboundSilenceSec, 180, "默认入站静默门槛 180s");
        eq(d.maxGentleAttempts, 1, "默认温和唤醒 1 次");
        eq(d.reloginMaxPerDay, 1, "24h 自动重拉硬上限 1 次");
        ok(!d.isCustomizedFromLimited(), "默认档不应标为已微调");
        eq(d.modeDisplayTitle(), "有限（推荐默认）", "默认档标题");

        // 2. 旧版 v1 配置自动迁入 limited，且完整保留原 silenceThresholdMs
        String v1 = "{\"v\":1,\"silenceThresholdMs\":7200000,\"selfHealEnabled\":false}";
        KeepAliveProfile migrated = KeepAliveProfile.fromJson(v1);
        eq(migrated.mode, KeepAliveProfile.MODE_LIMITED, "旧版 v1 应自动迁入 limited");
        ok(migrated.migratedFromV1, "应标记 migratedFromV1=true");
        eq(migrated.silenceThresholdMin, 120, "旧版静默阈值 120 分钟应保留");
        ok(migrated.isCustomizedFromLimited(), "120 分钟偏离默认 60 分钟应标为已微调");

        // 3. 全面模式已开放：用户主动选择即生效（不再被拒绝）
        KeepAliveProfile fromFull = KeepAliveProfile.fromJson("{\"v\":2,\"keepaliveMode\":\"full\"}");
        eq(fromFull.mode, KeepAliveProfile.MODE_FULL, "解析 full 应生效");
        ok(fromFull.isFull(), "isFull 应为 true");
        ok(!fromFull.fullModeRejected, "full 不应再被标记为拒绝");
        KeepAliveProfile tryFull = d.withMode("full");
        eq(tryFull.mode, KeepAliveProfile.MODE_FULL, "withMode(full) 应生效");
        ok(!tryFull.fullModeRejected, "withMode(full) 不应被拒绝");
        ok(tryFull.effectiveComponentRestart() && tryFull.effectiveComponentHangRecovery(), "全面允许恢复已退出与确证挂起的独立组件");
        ok(!d.effectiveComponentHangRecovery(), "有限不处理挂起组件");
        ok(d.effectiveComponentRestart(), "有限允许恢复已退出的独立组件");

        // 4. 关闭模式：所有自动化有效门禁一律 false
        KeepAliveProfile off = d.withMode("off");
        ok(off.isOff(), "切换 off 成功");
        ok(!off.effectiveAutoStartOnBoot(), "off 禁自动拉起");
        ok(!off.effectiveWatchdogEnabled(), "off 禁闹钟");
        ok(!off.effectiveNetworkRecoveryWake(), "off 禁网络唤醒");
        ok(!off.effectiveComponentRestart(), "off 不自动恢复任何组件");
        ok(!off.effectiveComponentHangRecovery(), "off 不处理挂起组件");
        eq(off.modeDisplayTitle(), "关闭（只观测）", "off 标题");
        eq(tryFull.modeDisplayTitle(), "全面", "full 标题");
        // 旧值与未知值保守回落有限，全面必须主动选
        eq(KeepAliveProfile.fromJson("{\"v\":2,\"keepaliveMode\":\"standard\"}").mode, KeepAliveProfile.MODE_LIMITED, "旧 standard 按有限执行");
        eq(KeepAliveProfile.fromJson("{\"v\":2,\"keepaliveMode\":\"bogus\"}").mode, KeepAliveProfile.MODE_LIMITED, "未知值回落有限");

        // 5. 微调标记 + 无损合并写回（保留未知扩展键，不丢嵌套 keepalive）
        KeepAliveProfile tuned = d.withHeartbeatFreezeSec(300).withWatchdogFusePerDay(10).withNetworkRecoveryWake(true);
        ok(tuned.isCustomizedFromLimited(), "微调后应识别 isCustomizedFromLimited");
        eq(tuned.modeDisplayTitle(), "有限（已微调）", "微调后标题");
        String existing = "{\"v\":1,\"customExt\":\"keep-me\",\"keepalive\":{\"judge\":{\"inboundSuspectMs\":5400000}}}";
        String merged = tuned.toMergedJson(existing);
        ok(merged.contains("\"customExt\": \"keep-me\""), "合并写回不得丢弃未知顶层字段");
        ok(merged.contains("\"keepaliveMode\": \"limited\""), "写回顶层 keepaliveMode");
        ok(merged.contains("\"selfHealEnabled\": true"), "写回兼容 selfHealEnabled");
        ok(merged.contains("\"inboundSuspectMs\": 5400000"), "保留既有 judge 扩展字段");
        ok(merged.contains("\"heartbeatFreezeMs\": 300000"), "写回新硬冻结门槛");

        KeepAliveProfile roundtrip = KeepAliveProfile.fromJson(merged);
        eq(roundtrip.heartbeatFreezeSec, 300, "roundtrip heartbeatFreezeSec");
        eq(roundtrip.watchdogFusePerDay, 10, "roundtrip watchdogFusePerDay");
        ok(roundtrip.networkRecoveryWake, "roundtrip networkRecoveryWake");

        // 6. 越界夹取防呆
        KeepAliveProfile clamped = d.withHeartbeatFreezeSec(5).withWatchdogFusePerDay(99).withMaxGentleAttempts(99);
        eq(clamped.heartbeatFreezeSec, 30, "heartbeatFreezeSec 下限 30s");
        eq(clamped.watchdogFusePerDay, 20, "watchdogFusePerDay 上限 20");
        eq(clamped.maxGentleAttempts, 5, "maxGentleAttempts 上限 5");

        System.out.println("KeepAliveProfileTest OK (" + checks + " checks passed)");
    }
}
