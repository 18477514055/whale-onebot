package com.whaleonebot.ui;

/**
 * [layer: shell-android] QQ 登录与在线健康状态统一模型与纯逻辑解析器（零 Android 依赖，可进主机纯 Java 单测）。
 *
 * <p>首页红标、启动页状态卡、系统高优先级离线通知、远程快照同步全部共用这一份语义判定，
 * 避免出现「实际已掉线到 qr-ready，但界面还凭旧 identity.json 显示已登录」的分裂状态。
 */
public final class QqAuthState {

    public static final int LEVEL_ONLINE = 0;
    public static final int LEVEL_CONNECTING = 1;
    public static final int LEVEL_DEGRADED = 2;
    public static final int LEVEL_OFFLINE_ACTION = 3;

    public final String phase;
    public final String uin;
    public final boolean canQuickLogin;
    public final boolean needsManualLogin;
    public final String offlineReason;
    public final String offlineMessage;
    // 仅投影明确的原生来源，旧 phase / 本地原因码不能证明平台通知。
    private boolean nativeOfflineNotice;
    private boolean localTicketStop;
    private String quickResult = "";
    private String quickRecord = "", quickStage = "", quickFlag = "";
    private boolean restoredPrompt;
    private long unconfirmedSinceTraffic;
    public final String verifyUrl;
    public final long verifyAt;
    public final long qrAt;
    public final String msfStatus;
    public final long lastHealthyAt;
    public final String lastMsfError;
    public final long lastMsfErrorAt;
    public final long ssoTicketErrorCount;
    public final long ssoTicketStormSince;
    public final long lastInboundAt;
    public final String clientVer;
    public final String hostname;
    public final String kernelRelease;
    public final String error;

    // —— D290 健康扩展（契约 docs/2026-11-28-健康事件契约.md §4：只增不改，字段名不许自造） ——
    /** 最近一次静默四象限结算结论（SILENCE_NONE / SILENT_NO_REPLY / INBOUND_STALL_SUSPECT / QUIET_IDLE）；空串 = 还没结算过。 */
    public final String silenceVerdict;
    /** 本段在线已持续毫秒数（断线时暂停累计）。 */
    public final long onlineMs;
    /** 累计入站条数。 */
    public final long inboundMessages;
    /** 累计成功出站次数。 */
    public final long outboundOk;
    /** 累计失败出站次数。 */
    public final long outboundFail;
    /** 最近一次成功出站的时间戳（ms，0 = 从未成功）。 */
    public final long lastOutboundOkAt;
    /** 健康事件落盘 worker 的状态：ok / degraded；空串 = 没有这个字段。 */
    public final String writerState;
    /** bot.json 心跳文件的年龄（ms），越大越可能是本地假死。 */
    public final long heartbeatAgeMs;
    /**
     * ★ 2026-11-30：快照本身有多旧（ms）。-1 = 调用方没提供（远端快照 / 读不到文件）。
     * <p>为什么必须有它：机器人进程死了以后 `bot.json` 会**冻结在最后一刻**（内容仍是
     * `agent-running` / `msfStatus=online`），界面照着读就会把尸体当活人——
     * 用户 11-30 11:49 现场：进程 00:32 就没了，界面 11 小时后仍显示「已登录」。
     */
    public final long snapshotAgeMs;
    /** 快照已过期（默认阈值 120 秒）：**不许**再据此判断"在线/正常"，只能显示"不知道/已过期"。 */
    public final boolean snapshotStale;

    // —— 2026-12-02 新增：唤醒后哑火 / 持续 MSF=0 / 连出 1504 与账密实时回执字段（全部带安全默认值，兼容旧构造器） ——
    public final long lastWakeAt;
    public final long msfZeroHeldMs;
    public final long outboundFailStreak;
    public final String lastOutboundFailCode;
    public final boolean postWakeSilentSuspected;
    public final String pwdLoginRequestId;
    public final String pwdLoginStatus;
    public final String pwdLoginMessage;
    public final String pwdLoginUin;
    public final long pwdLoginAt;
    // —— 2026-12-05 新增：QQ 防风控状态闭环与冷启动预热实时遥测 ——
    public final String riskDefenseLevel;
    public final String riskDefenseReason;
    public final boolean coldStartActive;
    public final double coldStartAgeHours;
    public final long coldStartTotalHours;
    public final double coldStartRateFactor;

    public QqAuthState(
            String phase, String uin, boolean canQuickLogin, boolean needsManualLogin,
            String offlineReason, String offlineMessage, String verifyUrl, long verifyAt,
            long qrAt, String msfStatus, long lastHealthyAt,
            String clientVer, String hostname, String kernelRelease) {
        this(phase, uin, canQuickLogin, needsManualLogin, offlineReason, offlineMessage,
                verifyUrl, verifyAt, qrAt, msfStatus, lastHealthyAt,
                clientVer, hostname, kernelRelease, "");
    }

    public QqAuthState(
            String phase, String uin, boolean canQuickLogin, boolean needsManualLogin,
            String offlineReason, String offlineMessage, String verifyUrl, long verifyAt,
            long qrAt, String msfStatus, long lastHealthyAt,
            String clientVer, String hostname, String kernelRelease, String error) {
        // D290：老签名原样保留（编译兼容），8 个健康字段走安全默认值（空串 / 0）。
        this(phase, uin, canQuickLogin, needsManualLogin, offlineReason, offlineMessage,
                verifyUrl, verifyAt, qrAt, msfStatus, lastHealthyAt,
                clientVer, hostname, kernelRelease, error,
                "", 0L, 0L, 0L, 0L, 0L, "", 0L);
    }

    /**
     * D290 健康扩展构造器（契约 §4）。
     *
     * <p>新增字段一律追加在末尾，既有 14/15 参构造器仍可用 —— 旧调用不会编译失败。
     */
    public QqAuthState(
            String phase, String uin, boolean canQuickLogin, boolean needsManualLogin,
            String offlineReason, String offlineMessage, String verifyUrl, long verifyAt,
            long qrAt, String msfStatus, long lastHealthyAt,
            String clientVer, String hostname, String kernelRelease, String error,
            String silenceVerdict, long onlineMs, long inboundMessages,
            long outboundOk, long outboundFail, long lastOutboundOkAt,
            String writerState, long heartbeatAgeMs) {
        this(phase, uin, canQuickLogin, needsManualLogin, offlineReason, offlineMessage,
                verifyUrl, verifyAt, qrAt, msfStatus, lastHealthyAt,
                clientVer, hostname, kernelRelease, error,
                silenceVerdict, onlineMs, inboundMessages, outboundOk, outboundFail,
                lastOutboundOkAt, writerState, heartbeatAgeMs, -1L, false);
    }

    /** 快照新鲜度阈值：超过它就不许再拿快照当"在线"的证据（容器每 15s 写一次 bot.json）。 */
    public static final long STALE_AFTER_MS = 120_000L;

    /**
     * 全参数构造器（含快照新鲜度）。新增字段一律追加在末尾，旧调用不会编译失败。
     * @param snapshotAgeMs 快照年龄（ms）；-1 = 未知
     * @param snapshotStale 是否已过期（由 {@link #parseBotJson(String, long)} 按阈值算出）
     */
    public QqAuthState(
            String phase, String uin, boolean canQuickLogin, boolean needsManualLogin,
            String offlineReason, String offlineMessage, String verifyUrl, long verifyAt,
            long qrAt, String msfStatus, long lastHealthyAt,
            String clientVer, String hostname, String kernelRelease, String error,
            String silenceVerdict, long onlineMs, long inboundMessages,
            long outboundOk, long outboundFail, long lastOutboundOkAt,
            String writerState, long heartbeatAgeMs, long snapshotAgeMs, boolean snapshotStale) {
        this(phase, uin, canQuickLogin, needsManualLogin, offlineReason, offlineMessage,
                verifyUrl, verifyAt, qrAt, msfStatus, lastHealthyAt,
                clientVer, hostname, kernelRelease, error,
                silenceVerdict, onlineMs, inboundMessages, outboundOk, outboundFail,
                lastOutboundOkAt, writerState, heartbeatAgeMs, snapshotAgeMs, snapshotStale,
                "", 0L, 0L, 0L, 0L);
    }

    /**
     * 全参数构造器（含快照新鲜度与 MSF 票据失效风暴字段）。
     */
    public QqAuthState(
            String phase, String uin, boolean canQuickLogin, boolean needsManualLogin,
            String offlineReason, String offlineMessage, String verifyUrl, long verifyAt,
            long qrAt, String msfStatus, long lastHealthyAt,
            String clientVer, String hostname, String kernelRelease, String error,
            String silenceVerdict, long onlineMs, long inboundMessages,
            long outboundOk, long outboundFail, long lastOutboundOkAt,
            String writerState, long heartbeatAgeMs, long snapshotAgeMs, boolean snapshotStale,
            String lastMsfError, long lastMsfErrorAt,
            long ssoTicketErrorCount, long ssoTicketStormSince, long lastInboundAt) {
        this(phase, uin, canQuickLogin, needsManualLogin, offlineReason, offlineMessage,
                verifyUrl, verifyAt, qrAt, msfStatus, lastHealthyAt,
                clientVer, hostname, kernelRelease, error,
                silenceVerdict, onlineMs, inboundMessages, outboundOk, outboundFail,
                lastOutboundOkAt, writerState, heartbeatAgeMs, snapshotAgeMs, snapshotStale,
                lastMsfError, lastMsfErrorAt, ssoTicketErrorCount, ssoTicketStormSince, lastInboundAt,
                0L, 0L, 0L, "", false, "", "", "", "", 0L);
    }

    /** 全参数构造器（含假绿灯异常审计与账密登录实时回执，向后兼容旧调用）。 */
    public QqAuthState(
            String phase, String uin, boolean canQuickLogin, boolean needsManualLogin,
            String offlineReason, String offlineMessage, String verifyUrl, long verifyAt,
            long qrAt, String msfStatus, long lastHealthyAt,
            String clientVer, String hostname, String kernelRelease, String error,
            String silenceVerdict, long onlineMs, long inboundMessages,
            long outboundOk, long outboundFail, long lastOutboundOkAt,
            String writerState, long heartbeatAgeMs, long snapshotAgeMs, boolean snapshotStale,
            String lastMsfError, long lastMsfErrorAt,
            long ssoTicketErrorCount, long ssoTicketStormSince, long lastInboundAt,
            long lastWakeAt, long msfZeroHeldMs, long outboundFailStreak,
            String lastOutboundFailCode, boolean postWakeSilentSuspected,
            String pwdLoginRequestId, String pwdLoginStatus, String pwdLoginMessage,
            String pwdLoginUin, long pwdLoginAt) {
        this(phase, uin, canQuickLogin, needsManualLogin, offlineReason, offlineMessage,
                verifyUrl, verifyAt, qrAt, msfStatus, lastHealthyAt,
                clientVer, hostname, kernelRelease, error,
                silenceVerdict, onlineMs, inboundMessages, outboundOk, outboundFail,
                lastOutboundOkAt, writerState, heartbeatAgeMs, snapshotAgeMs, snapshotStale,
                lastMsfError, lastMsfErrorAt, ssoTicketErrorCount, ssoTicketStormSince, lastInboundAt,
                lastWakeAt, msfZeroHeldMs, outboundFailStreak, lastOutboundFailCode, postWakeSilentSuspected,
                pwdLoginRequestId, pwdLoginStatus, pwdLoginMessage, pwdLoginUin, pwdLoginAt,
                "unknown", "", false, 0.0, 48L, 1.0);
    }

    /** 全参数构造器（含防风控三档状态与 48h 冷启动预热遥测）。 */
    public QqAuthState(
            String phase, String uin, boolean canQuickLogin, boolean needsManualLogin,
            String offlineReason, String offlineMessage, String verifyUrl, long verifyAt,
            long qrAt, String msfStatus, long lastHealthyAt,
            String clientVer, String hostname, String kernelRelease, String error,
            String silenceVerdict, long onlineMs, long inboundMessages,
            long outboundOk, long outboundFail, long lastOutboundOkAt,
            String writerState, long heartbeatAgeMs, long snapshotAgeMs, boolean snapshotStale,
            String lastMsfError, long lastMsfErrorAt,
            long ssoTicketErrorCount, long ssoTicketStormSince, long lastInboundAt,
            long lastWakeAt, long msfZeroHeldMs, long outboundFailStreak,
            String lastOutboundFailCode, boolean postWakeSilentSuspected,
            String pwdLoginRequestId, String pwdLoginStatus, String pwdLoginMessage,
            String pwdLoginUin, long pwdLoginAt,
            String riskDefenseLevel, String riskDefenseReason,
            boolean coldStartActive, double coldStartAgeHours, long coldStartTotalHours, double coldStartRateFactor) {
        this.phase = safe(phase);
        this.uin = safe(uin);
        this.canQuickLogin = canQuickLogin;
        this.needsManualLogin = needsManualLogin;
        this.offlineReason = safe(offlineReason);
        this.offlineMessage = safe(offlineMessage);
        this.verifyUrl = safe(verifyUrl);
        this.verifyAt = verifyAt;
        this.qrAt = qrAt;
        this.msfStatus = safe(msfStatus);
        this.lastHealthyAt = lastHealthyAt;
        this.lastMsfError = safe(lastMsfError);
        this.lastMsfErrorAt = nonNeg(lastMsfErrorAt);
        this.ssoTicketErrorCount = nonNeg(ssoTicketErrorCount);
        this.ssoTicketStormSince = nonNeg(ssoTicketStormSince);
        this.lastInboundAt = nonNeg(lastInboundAt);
        this.lastWakeAt = nonNeg(lastWakeAt);
        this.msfZeroHeldMs = nonNeg(msfZeroHeldMs);
        this.outboundFailStreak = nonNeg(outboundFailStreak);
        this.lastOutboundFailCode = safe(lastOutboundFailCode);
        this.postWakeSilentSuspected = postWakeSilentSuspected;
        this.pwdLoginRequestId = safe(pwdLoginRequestId);
        this.pwdLoginStatus = safe(pwdLoginStatus);
        this.pwdLoginMessage = safe(pwdLoginMessage);
        this.pwdLoginUin = safe(pwdLoginUin);
        this.pwdLoginAt = nonNeg(pwdLoginAt);
        this.clientVer = safe(clientVer);
        this.hostname = safe(hostname);
        this.kernelRelease = safe(kernelRelease);
        this.error = safe(error);
        this.silenceVerdict = safe(silenceVerdict);
        this.onlineMs = nonNeg(onlineMs);
        this.inboundMessages = nonNeg(inboundMessages);
        this.outboundOk = nonNeg(outboundOk);
        this.outboundFail = nonNeg(outboundFail);
        this.lastOutboundOkAt = nonNeg(lastOutboundOkAt);
        this.writerState = safe(writerState);
        this.heartbeatAgeMs = nonNeg(heartbeatAgeMs);
        this.snapshotAgeMs = snapshotAgeMs;
        this.snapshotStale = snapshotStale;
        String rLvl = safe(riskDefenseLevel).toLowerCase(java.util.Locale.ROOT);
        this.riskDefenseLevel = ("red".equals(rLvl) || "yellow".equals(rLvl) || "green".equals(rLvl)) ? rLvl : "unknown";
        this.riskDefenseReason = safe(riskDefenseReason);
        this.coldStartActive = coldStartActive;
        this.coldStartAgeHours = coldStartAgeHours < 0.0 ? 0.0 : coldStartAgeHours;
        this.coldStartTotalHours = coldStartTotalHours > 0L ? coldStartTotalHours : 48L;
        this.coldStartRateFactor = (coldStartRateFactor > 0.0 && coldStartRateFactor <= 1.0) ? coldStartRateFactor : 1.0;
    }

    public static QqAuthState empty() {
        return new QqAuthState("", "", false, false, "", "", "", 0L, 0L, "", 0L, "", "", "", "");
    }

    /** 仅用于展示：进程退出后不沿用旧在线态或二维码，但保留已确认的退出原因。 */
    public QqAuthState forDisplay(boolean qqRunning) {
        if (qqRunning || hasConfirmedSessionEnd() || hasQuickOutcome() || isFatalError()) return this;
        return empty();
    }

    /** 解析 bot.json 原文（使用仓内纯 Java BotConfigJson，不依赖 org.json / Android）。 */
    public static QqAuthState parseBotJson(String jsonText) {
        return parseBotJson(jsonText, -1L);
    }

    /**
     * 解析 bot.json 原文 + **快照年龄**。
     * @param snapshotAgeMs bot.json 距今多少毫秒；-1（或 <0）= 不知道。不知道时**不**判过期（避免把远端快照误判成尸体）。
     */
    public static QqAuthState parseBotJson(String jsonText, long snapshotAgeMs) {
        if (jsonText == null || jsonText.trim().isEmpty()) return empty();
        boolean stale = snapshotAgeMs >= 0L && snapshotAgeMs > STALE_AFTER_MS;
        try {
            Object doc = BotConfigJson.parse(jsonText);
            QqAuthState state = new QqAuthState(
                    str(doc, "phase"),
                    str(doc, "uin"),
                    bool(doc, "canQuickLogin", false),
                    bool(doc, "needsManualLogin", false),
                    str(doc, "offlineReason"),
                    str(doc, "offlineMessage"),
                    str(doc, "verifyUrl"),
                    num(doc, "verifyAt", 0L),
                    num(doc, "qrAt", 0L),
                    str(doc, "msfStatus"),
                    num(doc, "lastHealthyAt", 0L),
                    str(doc, "clientVer"),
                    str(doc, "hostname"),
                    str(doc, "kernelRelease"),
                    str(doc, "error"),
                    // —— D290 健康段（契约 §4）；缺字段时 str→"" / num→0，绝不猜、绝不给假值 ——
                    str(doc, "health.silence.lastVerdict"),
                    num(doc, "health.silence.onlineMs", 0L),
                    num(doc, "health.silence.counts.inboundMessages", 0L),
                    num(doc, "health.silence.counts.outboundOk", 0L),
                    num(doc, "health.silence.counts.outboundFail", 0L),
                    num(doc, "health.lastOutboundOkAt", 0L),
                    str(doc, "health.writer.state"),
                    num(doc, "health.heartbeat.ageMs", 0L),
                    snapshotAgeMs,
                    stale,
                    str(doc, "lastMsfError"),
                    num(doc, "lastMsfErrorAt", 0L),
                    num(doc, "health.sso.ticketErrorCount", 0L),
                    num(doc, "health.sso.ticketStormSince", 0L),
                    num(doc, "health.lastInboundAt", 0L),
                    num(doc, "lastWakeAt", 0L),
                    num(doc, "health.anomaly.msfZeroHeldMs", 0L),
                    num(doc, "health.anomaly.outboundFailCount", 0L),
                    str(doc, "health.anomaly.lastOutboundFailCode"),
                    bool(doc, "health.anomaly.postWakeSilentSuspected", false),
                    str(doc, "pwdLoginStatus.requestId"),
                    str(doc, "pwdLoginStatus.status"),
                    str(doc, "pwdLoginStatus.message"),
                    str(doc, "pwdLoginStatus.uin"),
                    num(doc, "pwdLoginStatus.at", 0L),
                    str(doc, "riskDefense.level"),
                    str(doc, "riskDefense.reason"),
                    bool(doc, "coldStartWarmup.active", false),
                    dbl(doc, "coldStartWarmup.ageHours", 0.0),
                    num(doc, "coldStartWarmup.totalHours", 48L),
                    dbl(doc, "coldStartWarmup.rateFactor", 1.0)
            );
            state.nativeOfflineNotice = "kicked-offline".equals(state.phase)
                    && "native.lifecycle".equals(str(doc, "terminalEvidence.source"))
                    && num(doc, "terminalEvidence.observedAt", 0L) > 0;
            state.localTicketStop = "token-expired".equals(state.phase)
                    && "local.ticket_rule".equals(str(doc,"terminalEvidence.source"))
                    && num(doc,"terminalEvidence.observedAt",0L)>0;
            Object rawCode = BotConfigJson.get(doc, "quickLoginResultCode");
            String quickCode = rawCode instanceof BotConfigJson.Num || rawCode instanceof String ? rawCode.toString().trim() : "";
            state.quickRecord = str(doc, "quickRecord");
            state.quickFlag = str(doc, "quickFlag");
            state.quickStage = str(doc, "quickStage");
            state.restoredPrompt = bool(doc, "restoredPrompt", false);
            state.unconfirmedSinceTraffic = num(doc, "unconfirmedSinceTraffic", 0L);
            if (state.needsManualLogin && ("token-expired".equals(state.phase) || "waiting-manual-login".equals(state.phase)) && quickCode.matches("-?[0-9]{1,9}"))
                state.quickResult = quickCode;
            return state;
        } catch (Throwable ignored) {
            return empty();
        }
    }

    public boolean restoredPrompt() { return restoredPrompt; }
    public boolean hasNativeOfflineNotice() { return nativeOfflineNotice; }
    public boolean stoppedByTicketRule() { return ticketSessionEnded(); }

    public boolean hasQuickOutcome() {
        return !quickResult.isEmpty() || (needsManualLogin && "waiting-manual-login".equals(phase)
                && quickStage.matches("not_submitted|cancelled|unavailable|channel_timeout|identity_rejected|exception|verification|rejected"));
    }

    public String quickRecordLabel() {
        switch (quickRecord) {
            case "eligible": return "rejected".equals(quickStage) && "140022015".equals(quickResult)
                    ? "有记录，本次快登已被拒绝" : "已匹配，可尝试";
            case "missing": return "列表为空";
            case "not_eligible":
                switch (quickFlag) {
                    case "disabled": return "有记录，快登标志为否";
                    case "absent": return "有记录，未返回快登标志";
                    case "non_boolean": return "有记录，快登标志格式未知";
                    case "mixed": return "多条记录的快登标志不一致";
                    default: return "有记录，未确认可快登";
                }
            case "mismatch": return "未匹配机器人";
            case "ambiguous": return "无法唯一确认账号";
            case "read_error": return "读取异常";
            case "read_timeout": return "读取超时";
            case "unavailable": return "列表接口不可用";
            default: return "未核验";
        }
    }

    private boolean ticketSessionEnded() {
        if(localTicketStop) return true;
        // 17:47 旧版止损分支保存过渡相位后退出，留下可确认的原因码和人工介入标记。
        return needsManualLogin
                && ("token-expired".equals(phase) || "recovering".equals(phase))
                && ("sso_ticket_revoked_-10003".equals(offlineReason)
                    || "sso_ticket_revoked_-10004".equals(offlineReason));
    }

    /** 持久化的会话终态不是心跳；后续快照过期不抹掉已知的故障。 */
    public boolean hasConfirmedSessionEnd() {
        return ticketSessionEnded() || (!hasQuickOutcome() && ("token-expired".equals(phase) || "kicked-offline".equals(phase)));
    }

    /** 快照数据新鲜度，只说明多久未更新，不覆盖已知的会话终态。 */
    public String snapshotNote() {
        if (!snapshotStale) return "";
        long min = Math.max(1L, Math.round(snapshotAgeMs / 60000.0));
        String age = "数据已过期（" + min + " 分钟前）";
        return hasConfirmedSessionEnd() ? age + " · 上面是最后一次确认的故障" : age + " · 当前状态未知";
    }

    /** 状态详情与新鲜度分别投影，供各看板共用。 */
    public String monitorDetail(boolean containerRunning) {
        if (!snapshotStale) return detailMessage(containerRunning);
        if (hasConfirmedSessionEnd() || hasQuickOutcome()) return detailMessage(containerRunning) + "\n" + snapshotNote();
        return snapshotNote() + (phase.isEmpty() ? "" : "\n最后记录：" + phase);
    }

    /** 容器/协议进程是否因启动或运行时致命错误退出（不再误显示为「启动中…」）。 */    public boolean isFatalError() {
        return "bot-start-failed".equals(phase)
                || "uncaught".equals(phase)
                || "unhandled-rejection".equals(phase)
                || "connect-failed".equals(phase)
                || "session-init-threw".equals(phase)
                || "getMsgService-threw".equals(phase)
                || "invalid-session-id".equals(phase)
                || "machine-guid-unavailable".equals(phase)
                || "machine-guid-invalid".equals(phase)
                || "agent-failed".equals(phase);
    }

    /** 原生 MSF 长连接是否处于明确断开态（onMSFStatusChange 2 = kDisconnected / login-disconnected）。 */
    public boolean isMsfDisconnected() {
        if (msfStatus.isEmpty()) return false;
        String low = msfStatus.toLowerCase(java.util.Locale.ROOT);
        return "2".equals(low)
                || "disconnected".equals(low)
                || "kdisconnected".equals(low)
                || "login-disconnected".equals(low);
    }

    /**
     * 底层 MSF 会话票据是否持续失效（-10003 / -10004 连环报错）。
     *
     * <p>用于根治「msfStatus 仍假报 1、但服务端已判定小号下线且连续刷 -10003」时，全界面继续绿灯假在线的盲区。
     */
    public boolean isSsoTicketInvalid() {
        if (snapshotStale) return false;
        if (ssoTicketErrorCount >= 3L) return true;
        // 兼容老版 bot.json 无 health.sso 段时：仅对明确无 A2 票据（-10003）直接标异常；
        // 单个 -10004 须等 ssoTicketErrorCount>=3 才标，防止单次偶发误报。
        return ssoTicketErrorCount == 0L && ssoTicketStormSince == 0L && "-10003".equals(lastMsfError);
    }

    /** 是否命中保守纯观测异常（唤醒后哑火 / 持续 MSF=0 / 连续发送失败 1504）：绝不能报纯绿在线。 */
    public boolean isAnomalyDegraded() {
        if (snapshotStale) return false;
        return postWakeSilentSuspected
                || unconfirmedSinceTraffic >= 2L
                || outboundFailStreak >= 2L
                || msfZeroHeldMs >= 60_000L
                || offlineReason.startsWith("post_wake_")
                || offlineReason.startsWith("outbound_fail_")
                || offlineReason.startsWith("msf_zero_");
    }

    /** 独立静默/哑火预警短文案（供手机与桌面控制台角标使用）；正常返回空串。 */
    public String silenceAlertBadge() {
        if (snapshotStale) return "";
        if (postWakeSilentSuspected || offlineReason.startsWith("post_wake_")) return "⚠ 唤醒后零入站";
        if (unconfirmedSinceTraffic >= 2) return "发送回执待核对";
        if (outboundFailStreak >= 2L || offlineReason.startsWith("outbound_fail_")) {
            return "⚠ 发送连败" + (lastOutboundFailCode.isEmpty() ? "" : "(" + lastOutboundFailCode + ")");
        }
        if (msfZeroHeldMs >= 60_000L || offlineReason.startsWith("msf_zero_")) return "⚠ MSF=0 持续记录";
        if ("INBOUND_STALL_SUSPECT".equals(silenceVerdict)) return "⚠ 窗口内未见入站";
        if ("SILENT_NO_REPLY".equals(silenceVerdict)) return "⚠ 窗口内无成功出站记录";
        return "";
    }

    /**
     * 当前是否真正处于已登录在线态（不再轻信磁盘陈旧 identity.json，且 MSF 断开、票据失效、唤醒后哑火或仍处于会话初始化中时不报假在线）。
     *
     * <p>★ 2026-12-02 真机实测修复：扫码完成后容器可能停留在 waiting-session-ready 长达数分钟（sessionId=null、onebot=null、
     * 尚未向腾讯完成 Linux 在线注册），此前把 authenticated/initializing-session/waiting-session-ready 算进 isOnline()
     * 导致 App 提前亮绿灯。现严格仅在 OneBot 桥已真正就绪后才视为在线。
     */
    public boolean isOnline() {
        // ★ 快照过期 ⇒ 一律不算在线。进程死后 bot.json 会冻结在"最后一刻的在线态"，
        //   照着它说"已登录"就是拿尸体当活人（2026-11-30 11:49 现场：进程 00:32 就没了）。
        if (snapshotStale) return false;
        if (isMsfDisconnected()) return false;
        if (isSsoTicketInvalid()) return false;
        if (isAnomalyDegraded()) return false;
        return !uin.isEmpty() && ("onebot-ready".equals(phase)
                || "agent-started".equals(phase)
                || "agent-running".equals(phase));
    }

    /** 是否处于已通过登录校验、正在初始化 QQ 原生会话的过渡阶段（尚未真正上线）。 */
    public boolean isSessionInitializing() {
        if (snapshotStale) return false;
        return "authenticated".equals(phase)
                || "initializing-session".equals(phase)
                || "starting-session".equals(phase)
                || "waiting-session-ready".equals(phase)
                || "session-ready".equals(phase);
    }

    /** 当前是否明确掉线且需要人工重新上线（应弹高优先级通知 + 首页红标）。 */
    public boolean isOfflineAlert() {
        if ("kicked-offline".equals(phase)
                || "token-expired".equals(phase)
                || "waiting-manual-login".equals(phase)
                || "verify-required".equals(phase)
                || "qr-ready".equals(phase)) {
            return true;
        }
        return needsManualLogin && !isOnline();
    }

    public boolean hasVerifyChallenge() {
        return "verify-required".equals(phase) && isSafeHttpsTencentUrl(verifyUrl);
    }

    public int healthLevel(boolean containerRunning) {
        if (!containerRunning) return LEVEL_OFFLINE_ACTION;
        if (isOnline()) return LEVEL_ONLINE;
        if (isFatalError() || isOfflineAlert()) return LEVEL_OFFLINE_ACTION;
        if ("degraded".equals(phase) || isMsfDisconnected() || isSsoTicketInvalid() || isAnomalyDegraded()) return LEVEL_DEGRADED;
        return LEVEL_CONNECTING;
    }

    /** 首页 QQ 卡片与顶部横幅用的简短状态胶囊文案。 */
    public String shortBadge(boolean containerRunning) {
        if (ticketSessionEnded()) return "本地保护已停止 QQ · 待人工登录";
        if ("verification".equals(quickStage) && hasQuickOutcome()) return "免扫码登录需要验证";
        if (!quickResult.isEmpty()) return "上次免扫码登录未通过 · " + quickResult;
        if (hasQuickOutcome()) return "免扫码登录未完成";
        if ("kicked-offline".equals(phase)) return nativeOfflineNotice ? "收到 QQ 下线通知" : "QQ 下线记录 · 待人工登录";
        if ("token-expired".equals(phase)) return "QQ 会话失效 · 待人工登录";
        if (snapshotStale) return "当前状态未知";
        if (!containerRunning) return "容器未启动";
        if (isOnline() && ssoTicketErrorCount > 0) return "会话错误待核对";
        if (isOnline()) return "在线 · " + uin;
        if (isFatalError()) return "启动异常 · " + phase;
        if ("qr-ready".equals(phase)) return "待扫码确认";
        if ("scanned".equals(phase)) return "已扫码 · 待确认";
        if ("verify-required".equals(phase)) return "待完成 QQ 安全验证";
        if ("quick-login".equals(phase)) {
            if ("waiting_channel".equals(quickStage)) return "等待 QQ 登录通道";
            if ("reading_list".equals(quickStage)) return "正在检查本机登录记录";
            if ("accepted".equals(quickStage)) return "快登已受理 · 待确认身份";
            if ("unconfirmed".equals(quickStage)) return "已提交快登 · 结果未知";
            return "正在提交免扫码登录";
        }
        if (isSessionInitializing()) return "初始化 QQ 会话中…";
        if ("waiting-manual-login".equals(phase)) return "等待人工登录";
        if (isMsfDisconnected()) return "长连接断开";
        if (isSsoTicketInvalid()) return "票据异常" + (lastMsfError.matches("-?[0-9]{1,15}") ? " · " + lastMsfError : "");
        if (postWakeSilentSuspected || offlineReason.startsWith("post_wake_")) return "唤醒后零入站";
        if (unconfirmedSinceTraffic >= 2) return "发送回执待核对";
        if (outboundFailStreak >= 2L || offlineReason.startsWith("outbound_fail_")) {
            return "连续发送报错" + (lastOutboundFailCode.isEmpty() ? "" : " · " + lastOutboundFailCode);
        }
        if (msfZeroHeldMs >= 60_000L || offlineReason.startsWith("msf_zero_")) return "MSF=0 持续记录";
        if ("degraded".equals(phase)) return "连接状态待核对";
        if (phase.isEmpty() || "stopped".equals(phase)) return "QQ 待启动";
        if ("starting".equals(phase)) return "启动中…";
        if ("requesting-qr".equals(phase)) return "请求二维码中…";
        return "状态记录 · " + phase;
    }

    /** 给人看的一句话人话诊断说明。 */
    public String detailMessage(boolean containerRunning) {
        if (ticketSessionEnded()) {
            String code = offlineReason.substring("sso_ticket_revoked_".length());
            return "连续会话错误（末码 " + code + "）触发本地停止，平台原因未知。"
                    + (unconfirmedSinceTraffic > 0 ? "停止前有 " + unconfirmedSinceTraffic + " 次发送未获回执。" : "")
                    + "停止时本机记录：" + quickRecordLabel() + "。可先点「免扫码登录」，不会自动出码。";
        }
        if (hasQuickOutcome()) {
            String result = quickResult.isEmpty() ? "" : "（原生返回 " + quickResult + "）";
            if ("rejected".equals(quickStage) && "140022015".equals(quickResult))
                return ("eligible".equals(quickRecord) ? "已找到本机记录，但" : "")
                        + "QQ 未接受本次免扫码登录" + result + "，未建立新登录。请手动扫码，不必反复点快登。";
            switch (quickStage) {
                case "channel_timeout": return "登录通道未就绪，尚未提交快登。";
                case "not_submitted": return "本机登录记录：" + quickRecordLabel() + "。未提交快登。";
                case "unavailable": return "当前 QQ 没有快登接口，未提交快登。";
                case "cancelled": return "请求已过期或登录方式已变更，未提交快登。";
                case "identity_rejected": return "返回的账号与机器人身份不符，已在本机拦截。";
                case "exception": return "快登调用异常，结果未知。请先核对登录状态。";
                case "verification": return "QQ 要求额外验证" + result + "。请按 QQ 提示操作。";
                default: return ("eligible".equals(quickRecord) ? "已找到本机快登记录。" : "")
                        + "上次免扫码登录未通过" + result + "，未建立新登录。需要重新授权时可手动获取二维码。";
            }
        }
        if ("kicked-offline".equals(phase)) return nativeOfflineNotice
                ? "QQ 原生回调记录了下线通知。请核对通知原文，按需手动登录。"
                : "最近记录为 QQ 下线，来源未知。请核对原始记录，按需手动登录。";
        if ("token-expired".equals(phase)) return "最近记录为登录失效。请核对登录返回，按需手动扫码。";
        if (snapshotStale) return snapshotNote();
        if (!containerRunning) return "容器尚未启动，请先点击「启动容器」或「一键部署向导」。";
        if (isOnline() && ssoTicketErrorCount > 0) return "收到会话错误，等待新的收发证据。尚未判定下线。";
        if (isOnline()) {
            return "QQ 协议已就绪（" + uin + "），本机快登记录：" + quickRecordLabel();
        }
        if (isSessionInitializing()) {
            return "登录凭据已确认（" + (uin.isEmpty() ? "加载中" : uin) + "），正在等待 QQ 原生会话与 OneBot 通道就绪（就绪后再显示在线）…";
        }
        if (isFatalError()) {
            return "QQ 启动或运行报错（" + phase + (error.matches("[A-Z][A-Z0-9_]{1,63}") ? "：" + error : "") + "），请核对诊断日志。";
        }
        if (isMsfDisconnected()) return "快照记录 QQ 原生通道（MSF）断开。请核对后续连接状态。";
        if (isSsoTicketInvalid()) {
            String cnt = ssoTicketErrorCount > 0 ? ("（记录 " + ssoTicketErrorCount + " 次）") : "";
            return shortBadge(true) + cnt + "。请核对原始返回和最近收发记录，登录状态待核对。";
        }
        if (unconfirmedSinceTraffic >= 2) return "已有 " + unconfirmedSinceTraffic + " 次发送未获回执，之后未见新入站或成功出站。送达情况未知，请勿重复发送。";
        if (isAnomalyDegraded()) return silenceAlertBadge() + "。请核对同期连接和收发记录。";
        if ("degraded".equals(phase)) return "QQ 状态记录为 degraded，请核对连接及最近收发记录。";
        if ("qr_request_failed".equals(offlineReason)) return "请求二维码未完成，请核对本次请求记录。";
        if ("waiting-manual-login".equals(phase)) return "当前未登录 QQ，按需选择下方任意上线方式（已关闭后台自动刷码）。";
        if (phase.isEmpty() || "stopped".equals(phase)) return "容器已就绪，尚未收到 QQ 启动状态。请点「打开 QQ」，再按需选择登录方式。";
        if ("qr-ready".equals(phase)) return "二维码已生成，请扫码并在手机上确认登录。";
        if ("scanned".equals(phase)) return "已扫码，请在手机上确认登录。";
        if ("verify-required".equals(phase)) return "请按 QQ 提示完成安全验证。";
        return shortBadge(true);
    }

    /** 仅放行腾讯官方 HTTPS 域名（用于 verifyUrl / qrUrl 安全防线）。 */
    public static boolean isSafeHttpsTencentUrl(String url) {
        if (url == null) return false;
        String s = url.trim();
        if (!s.startsWith("https://") || s.length() > 2048) return false;
        try {
            String host = new java.net.URL(s).getHost();
            if (host == null) return false;
            String low = host.toLowerCase(java.util.Locale.ROOT);
            return low.equals("qq.com") || low.endsWith(".qq.com")
                    || low.equals("tencent.com") || low.endsWith(".tencent.com")
                    || low.equals("gtimg.com") || low.endsWith(".gtimg.com")
                    || low.equals("gtimg.cn") || low.endsWith(".gtimg.cn");
        } catch (Throwable ignored) {
            return false;
        }
    }

    /** 构造调起手机 QQ 打开授权链接的 mqqapi URL（若无效返回空串）。 */
    public static String buildMobileQqDeepLink(String qrUrl) {
        if (!isSafeHttpsTencentUrl(qrUrl)) return "";
        try {
            String b64 = java.util.Base64.getEncoder().encodeToString(
                    qrUrl.trim().getBytes(java.nio.charset.StandardCharsets.UTF_8));
            return "mqqapi://forward/url?url_prefix=" + java.net.URLEncoder.encode(b64, "UTF-8")
                    + "&version=1&src_type=web";
        } catch (Throwable ignored) {
            return "";
        }
    }

    private static String safe(String s) {
        return s == null ? "" : s.trim();
    }

    private static long nonNeg(long v) {
        return v < 0L ? 0L : v;
    }

    /**
     * D290：bot.json 里到底有没有健康观测数据。
     *
     * <p>全为默认值说明 health 段还没写出来（writer 未起 / 老版本 bot.json），
     * 此时 UI 必须显示「还没有数据」，**不得**把「没读到」说成「一切正常」。
     */
    public boolean hasHealthData() {
        return !silenceVerdict.isEmpty()
                || onlineMs > 0L
                || heartbeatAgeMs > 0L
                || inboundMessages > 0L
                || outboundOk > 0L
                || outboundFail > 0L
                || lastOutboundOkAt > 0L
                || !writerState.isEmpty();
    }

    private static String str(Object doc, String path) {
        Object v = BotConfigJson.get(doc, path);
        return v instanceof String ? ((String) v).trim() : "";
    }

    private static boolean bool(Object doc, String path, boolean def) {
        Object v = BotConfigJson.get(doc, path);
        return v instanceof Boolean ? ((Boolean) v).booleanValue() : def;
    }

    private static long num(Object doc, String path, long def) {
        double d = BotConfigJson.numOf(BotConfigJson.get(doc, path));
        return Double.isNaN(d) ? def : Math.round(d);
    }

    private static double dbl(Object doc, String path, double def) {
        double d = BotConfigJson.numOf(BotConfigJson.get(doc, path));
        return Double.isNaN(d) ? def : d;
    }
}
