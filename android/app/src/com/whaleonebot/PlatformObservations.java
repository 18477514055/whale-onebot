package com.whaleonebot;

import java.util.HashMap;
import java.util.Map;

/** [layer: shell-android] Per-binding changes only. A failed probe is not a revoked session. */
final class PlatformObservations {
    private final Map<String,String> states = new HashMap<>();
    private final java.util.Set<String> pending = new java.util.HashSet<>();

    String observe(String key, boolean bili, String phase) {
        if (phase==null || phase.isEmpty()) return "";
        String previous=states.put(key,phase);
        if (phase.equals(previous)) return "";
        String prefix=bili?"BILI_":"DOUYIN_";
        if ("verified".equals(phase)) return pending.remove(key) ? prefix+"VERIFIED_AGAIN" : "";
        if ("stopped".equals(phase) || "removed".equals(phase) || "cancelled".equals(phase)) {
            pending.remove(key);
            return "";
        }
        String kind;
        switch (phase) {
            case "session_expired": case "reauth_required": kind="SESSION_EXPIRED";break;
            case "expired": kind=bili?"CONNECTION_CHANGED":"SESSION_EXPIRED";break;
            case "authorization_failed": case "failed": case "error": case "invalid_configuration":
            case "container_required": case "runtime_missing": case "identity_mismatch": kind="ERROR";break;
            case "offline": case "unverified": case "saved_unconfirmed": case "degraded": case "stale":
            case "disconnected": case "network_unavailable": case "network_error":
            case "session_unconfirmed": case "authorization_required": kind="CONNECTION_CHANGED";break;
            default: return "";
        }
        pending.add(key);
        return prefix+kind;
    }
}
