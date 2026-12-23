package com.whaleonebot.ui;

/** [layer: shell-android] 只投影当前证据；断开、核验失败和已确认失效不是同一种故障。 */
final class LoginShortcutPolicy {
    private LoginShortcutPolicy() {}

    enum State {
        OFF("未启"), STOPPED("未启动"), UNKNOWN("待核验"), PENDING("待登录"),
        SAVED("已保存"), RECORD("核验记录"), ONLINE("在线"),
        MANUAL("待人工登录", true), VERIFY("待验证", true), QUICK("快登未完成", true),
        PROTECTED("本地保护停止", true), NATIVE("收到下线通知", true), ENDED("下线记录", true),
        MISSING("进程待核", true), EXPIRED("登录已失效", true), REAUTH("需重新授权", true),
        CHALLENGE("授权码过期", true), MISMATCH("账号不符", true),
        DISCONNECTED("连接断开", true), NETWORK("网络待核", true),
        CHECK("状态待核", true), TRAFFIC("收发待核", true), TICKET("票据异常", true),
        FAILED("运行异常", true), AUTH_FAILED("授权未完成", true);

        final String label;
        final boolean action;
        State(String label) { this(label, false); }
        State(String label, boolean action) { this.label = label; this.action = action; }

        // 一台机器人可有多个账号。一条核验成功不能替其他绑定盖章。
        State merge(State next) {
            if (this == OFF || this == next) return next;
            if (next == OFF) return this;
            if (action || next.action) return action ? this : next;
            return UNKNOWN;
        }
    }

    static boolean fresh(long at, long now) {
        return at > 0 && now >= at && now - at <= QqAuthState.STALE_AFTER_MS;
    }

    static State qq(QqAuthState q, boolean live) {
        if (q == null) return State.UNKNOWN;
        // 进程已经退出也要保留明确的故障和快登回执，不能把拒绝快登说成票据失效。
        if (q.stoppedByTicketRule()) return State.PROTECTED;
        if (q.hasNativeOfflineNotice()) return State.NATIVE;
        if (q.hasQuickOutcome()) return State.QUICK;
        if (q.hasConfirmedSessionEnd()) return "kicked-offline".equals(q.phase) ? State.ENDED : State.EXPIRED;
        if (q.isFatalError() || "failed".equals(q.phase) || "error".equals(q.phase)) return State.FAILED;
        if (q.snapshotStale) return live || !q.uin.isEmpty() ? State.CHECK : State.STOPPED;
        if (q.isSsoTicketInvalid()) return State.TICKET;
        if (q.isMsfDisconnected() || "disconnected".equals(q.phase) || "offline".equals(q.phase)) return State.DISCONNECTED;
        if (!live) return q.isOnline() || q.isSessionInitializing() ? State.MISSING : State.STOPPED;
        if ("verify-required".equals(q.phase)) return State.VERIFY;
        if ("qr-ready".equals(q.phase) || "scanned".equals(q.phase)) return State.PENDING;
        if (q.isOfflineAlert() || q.needsManualLogin) return State.MANUAL;
        if (q.isAnomalyDegraded() || !q.silenceAlertBadge().isEmpty()) return State.TRAFFIC;
        if ("degraded".equals(q.phase) || q.ssoTicketErrorCount > 0) return State.CHECK;
        if (q.isOnline()) return State.ONLINE;
        return q.phase.isEmpty() || q.isSessionInitializing() ? State.UNKNOWN : State.PENDING;
    }

    static State bili(String state, String expected, String actual) {
        if (expected == null || expected.isEmpty()) return State.PENDING;
        if (BiliPlatformState.verified(state, expected, actual)) return State.ONLINE;
        switch (state == null ? "" : state) {
            case "verified": return actual == null || actual.isEmpty() ? State.CHECK : State.MISMATCH;
            case "identity_mismatch": return State.MISMATCH;
            case "reauth_required": case "authorization_required": return State.REAUTH;
            case "session_expired": return State.EXPIRED;
            case "expired": return State.CHALLENGE; // 本次扫码过期，不是已保存会话失效
            case "authorization_failed": return State.AUTH_FAILED;
            case "stopped": case "cancelled": return State.STOPPED;
            default: return connection(state);
        }
    }

    static State douyin(boolean saved, String state) {
        if (!saved) return State.PENDING;
        switch (state == null ? "" : state) {
            case "expired": case "session_expired": return State.EXPIRED;
            case "reauth_required": return State.REAUTH;
            case "verified": return State.RECORD; // 低频核验记录不是实时在线证明
            case "saved_unconfirmed": case "unverified": return State.CHECK;
            default:
                State issue = connection(state);
                return issue.action ? issue : State.SAVED;
        }
    }

    static State connection(String state) {
        switch (state == null ? "" : state) {
            case "offline": case "disconnected": return State.DISCONNECTED;
            case "network_error": case "network_unavailable": return State.NETWORK;
            case "error": case "failed": return State.FAILED;
            case "session_unconfirmed": case "degraded": case "stale": return State.CHECK;
            default: return State.UNKNOWN;
        }
    }
}
