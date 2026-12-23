package com.whaleonebot;

import com.whaleonebot.ui.BotConfigJson;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** Per-export projection. Neither unknown field names nor free text are copied by default. */
final class EvidenceRedactor {
    private static Set<String> words(String s) { return new HashSet<>(Arrays.asList(s.split(" "))); }

    private static final Set<String> IDS = words("id eventId bootId sessionId loginSegmentId operationId incidentId incidentKey previousSegmentId previousIncidentId "
            + "deviceId botId slotId traceId requestId accountId selfId self_id uin uid userId user_id groupId group_id "
            + "messageId message_id msgId chatKey peerId senderId sender_id by fp ip loginIp evidenceRef model tool");
    private static final Set<String> CLOCKS = words("tsWall at observedAt capturedAt occurredAt timestamp ts time windowStartAt "
            + "windowEndAt startAt endAt startedAt endedAt lastInboundAt lastOutboundOkAt firstErrorAt lastErrorAt previousEndedAt firstUnconfirmedAt");
    private static final Set<String> NUMBERS = words("v seq tsMono ageMs durationMs elapsedMs onlineMs silenceWindowMs offlineMs msfFlaps5m "
            + "fdCount memfdCount rssBytes heapBytes cpuMs lagMs peak p50 p95 p99 groups count total argc changesLast30m "
            + "inboundBatches inboundMessages inboundProcessed outboundAttempts outboundOk outboundFail outboundBlocked "
            + "blocked dropped failedWrites writtenLines writtenBytes trafficWrittenLines threshold thresholdMs actual "
            + "consecutiveFails failCount attempt retries timeoutMs uptimeMs score passedCount totalCount exitCode "
            + "probeMs latencyMs statusCode httpStatus kickType appId pending queueDepth bytes msfStatus status result "
            + "intervalMs coverageMs writeErrors pendingBatches unconfirmedLines loopP95Ms loopResolutionMs availableBytes fdSoftLimit rounds sentCount "
            + "ticketErrorCount stormCount inboundSilentMs silenceNeedMs rc lifetimeMs bridgeRetcode clickElapsedMs nativeElapsedMs unconfirmedSinceTraffic "
            + "beforeBridge acceptedWithoutReceipt nonzeroReturn returnedWithId returnedWithoutId deltaIn deltaOutOk deltaOutFail delta10003 msfFlaps2m msfFlaps10m");
    private static final Set<String> FLAGS = words("ok success experimental sameDevice connected online alive canQuickLogin closing "
            + "needsManualLogin proxyConfigured partial degraded running userStopped truncated redacted bridgeCalled hasMessageId "
            + "ticketPending timedOut submitted acceptedWithoutReceipt archiveFailed summaryFailed detailTruncated timelineTruncated actionsTruncated unavailable authenticated");
    private static final Set<String> CHILDREN = words("snapshot meta counts rule result action process resource resources memory network "
            + "health heartbeat sso context runtime metrics connection environment notice operationResults");
    private static final Set<String> FLOW = words("groupIn privateIn history catchup ageUnknown startup echo duplicate allowed denied "
            + "blocked empty missingId selfUnknown effective stored skipped recordOnly throttled forwarded handled processing trigger "
            + "wakeSkipped budgetSkipped notTriggered modelStart modelReturn modelError submit protocolReturn protocolReject "
            + "messageId sendError sendUnknown sendBlocked accountingError ingressError runError toolError incident connected disconnected late verified "
            + "earlierGroupRecordOnly earlierDirect historyStart historySkip historyError historyDuplicatePage historyLiveSkip faceSyncRead faceCapacityRead faceReadError faceReadSkip");
    // These are sampled gauges, not stage names. Neither gauges nor counter values are identifiers.
    private static final Set<String> FLOW_GAUGES = words("ingressPending ingressOldestMs ingressPeak ingressRunning ingressPeakWaitMs "
            + "deferredTasks pendingAgeMs heldAgeMs leasedAgeMs deferredAgeMs");
    private static final Set<String> WINDOW_REASONS = words("closed gap segment stop");
    private static final Set<String> FLOW_NUM = words("startMs endMs minutes peak p50 p95 p99 groups writeErrors dropped unresolved "
            + "ageMaxMs rssBytes heapBytes cpuMs pending leased held deferred oldestAgeMs modelActive runActive wakePending "
            + "ingressChats readPending modelAttempts modelRetries modelFailures lagMs connectedMs ref run op n ageMs durationMs attempt");
    private static final Set<String> CODES = words("code localCode sourceCode nativeCode retcode errCode errorCode lastErrorCode nativeResult offlineReason");
    private static final Set<String> KNOWN_CODES = words("SILENCE_NONE SILENT_NO_REPLY INBOUND_STALL_SUSPECT QUIET_IDLE LOCAL_FREEZE "
            + "LOCAL_FREEZE_CLEARED ONLINE_SEGMENT_START ONLINE_SEGMENT_END INBOUND_BATCH INBOUND_MESSAGE INBOUND_PROCESSED "
            + "OUTBOUND_ATTEMPT OUTBOUND_OK OUTBOUND_FAIL OUTBOUND_BLOCKED TRAFFIC_MINUTE PROBE_OK PROBE_FAIL WATCHDOG_WAKE "
            + "WATCHDOG_QUICK_RESTART WATCHDOG_NOTIFY_OFFLINE WATCHDOG_FUSE_TRIPPED CONSOLE_WATCHDOG_RESTART MSF_STATUS_CHANGE "
            + "MSF_SSO_ERR MSF_DISCONNECT_DEBOUNCE MSF_ZERO_SUSTAINED OUTBOUND_FAIL_STREAK POST_WAKE_SILENT_OFFLINE WAKE_WINDOW_RESET "
            + "PASSWORD_LOGIN_RESULT KICKED_OFFLINE TOKEN_EXPIRED VERIFY_REQUIRED MANUAL_LOGIN_REQUIRED QUICK_LOGIN_FAILED QUICK_LOGIN_STAGE QUICK_LOGIN_OBSERVATION "
            + "PASSWORD_LOGIN_FAILED SSO_ANOMALY_OBSERVED SSO_ANOMALY_FOLLOWUP BOT_EXIT_ABNORMAL AGENT_EXIT_ABNORMAL USER_STOP_QQ "
            + "USER_START_QQ BILI_SESSION_EXPIRED BILI_ERROR DOUYIN_SESSION_EXPIRED DOUYIN_ERROR AGENT_LLM_FAIL AGENT_TOOL_FAIL "
            + "SESSION_SAMPLE_GAP TICKET_TRAFFIC_PENDING STORAGE_LOW FD_PRESSURE LOOP_DELAY_HIGH WRITER_BACKLOG TICKET_INBOUND_RESUMED TICKET_OUTBOUND_RESUMED "
            + "BILI_CONNECTION_CHANGED DOUYIN_CONNECTION_CHANGED BILI_VERIFIED_AGAIN DOUYIN_VERIFIED_AGAIN PLATFORM_SAMPLE_MISSING "
            + "MSF_FLAP_STORM_OBSERVED QQ_REPLY_PATH_SUSPECTED QQ_REPLY_PATH_EVIDENCE_CHANGED APPID_VERSION_MISMATCH COMPONENT_HANG_SKIPPED LOGIN_FAILURE_UNATTRIBUTED "
            + "AGENT_MEMORY_ERR AGENT_SEND_BLOCKED AGENT_SEND_FAIL SELFCHECK_SAMPLE SELFCHECK_FLIP CONFIG_CHANGED BOOT "
            + "EVENT_DROPPED_SAMPLE WRITER_DEGRADED WRITER_RECOVERED LOGIN_OK ONEBOT_READY NATIVE_KICKED_OFFLINE "
            + "NOT_KICKED QQ_SESSION_END MANUAL_LOGOUT PRE_OFFLINE_FORENSICS SEND_RATE_BLOCKED ONEBOT_AUTH_FAILED GROUP_MUTED_120 "
            + "RUNTIME_NOTICE CALLBACK_OBSERVED EGRESS_IP_READY EGRESS_IP_FLAP EGRESS_IP_CHANGED FLOW_MINUTE FLOW_15M FLOW_STAGE "
            + "FLOW_WINDOW ECONNREFUSED ECONNRESET ETIMEDOUT EPIPE ENOENT ENOSPC ENOTFOUND EACCES EAI_AGAIN EHOSTUNREACH "
            + "kicked_offline login_expired unknown native_kicked_offline LOGIN_OBSERVATION_END OUTBOUND_RESULT MEDIA_READ_RESULT FORWARD_READ_RESULT COMPONENT_RESTART_SKIPPED "
            + "SSO_TICKET_STORM_OFFLINE QQ_PROCESS_STOPPED_AWAITING_USER RISK_YELLOW RISK_RED RISK_HISTORY_ADVISORY CONSISTENCY_WARN CONSISTENCY_OK EGRESS_PROBE_FAILED LOGIN_SAMPLE AGENT_PLUGIN_FAIL AGENT_INCIDENT");
    private static final Set<String> ENUM_KEYS = words("src source platform domain kind evidence label phase prevPhase stage trigger "
            + "status decision severity level mode outcome reasonClass reason callback category");
    private static final Set<String> ENUM = words("observed inferred unknown true_offline silent_no_reply false_alarm manual_op delivery_observed delivery_not_seen "
            + "android agent container core onebot protocol native qq QQ qq_native qq-native native-bridge original-chat-bridge "
            + "qq_auth qq_send qq_msf qq_runtime bili bilibili douyin llm model plugin tool api gateway monitor flow forensics "
            + "local remote system network shell app process msf login runtime user platform error info warn warning critical "
            + "boot judge decision action result settlement config selfcheck traffic observation notice lifecycle event "
            + "online offline ready running stopped waiting-manual-login kicked-offline token-expired verify-required "
            + "agent-running onebot-ready disconnected connected degraded starting failed pending active ok success "
            + "qr-or-quick password-or-native user-logged-in periodic_5m live kicked_offline notify_offline no_attempt "
            + "attempt_failed blocked processed_but_skipped other stop closed gap segment native.login native.lifecycle native.action "
            + "native.qr local.lifecycle local.protocol local.bridge local.ticket_rule local.forensics local.history local.check "
            + "local.cache local.policy behavior-forensics egress-probe callback-observer authenticated qq_chat native_kicked_offline "
            + "beforeBridge acceptedWithoutReceipt nonzeroReturn returnedWithId returnedWithoutId diagnostic risk sso_ticket_storm "
            + "indexMiss readbackUnverified noVideo transferFailed mediaTimeout mediaCancelled mediaIndexChanged mediaRejected mediaEmpty mediaInline mediaPath mediaLink mediaNoLocator mediaMixed "
            + "forwardNodes forwardEmpty forwardMalformed forwardOuterRejected forwardInnerRejected forwardMissing forwardNested forwardUnsupported forwardTimeout forwardUnavailable "
            + "reauth_required session_expired session_unconfirmed identity_mismatch authorization_failed authorization_required runtime_missing container_required network_error network_unavailable expired invalid_configuration "
            + "native.msf native.quick_login native.login_list wait_for_user stop_session_and_wait_for_user sample living-memory memory sender send plugins");
    private static final Set<String> MSF_TEXT = words("InvalidD2 D2Key2NotExisted 登录已过期 登录态失效 连接超时 网络连接失败");
    private static final Set<String> PHRASES = words("收到登录成功回调，身份校验通过 本地结束本段观测 观测结束后的登录状态未知 未确认登录失效的具体原因 "
            + "对端是否收到未知 记录来源未知 缺少有效证据等级或引用 本地会话采样，非平台在线证明 未读取此时点的快登列表");
    private static final Pattern SAFE_REF = Pattern.compile("(?:health/)?(?:(?:android-events|agent-events|events|monitor|flow|forensics|traffic)-[0-9]{8}\\.jsonl|annotations\\.jsonl|(?:bot|blackbox|container|agent-standalone)\\.log(?:\\.1)?)(?:[:#]L?[0-9]{1,9})");
    private static final Pattern DIAGNOSTIC_FLAGS = Pattern.compile("(?:引用已过滤|证据等级或出处不足|诊断已截断|已过滤字段)(?:；(?:引用已过滤|证据等级或出处不足|诊断已截断|已过滤字段)){0,3}");
    private static final Pattern DELIVERY = Pattern.compile("(?:send_group_msg|send_private_msg|send_msg) · OneBot 返回 -?[0-9]{1,9} · (?:beforeBridge|acceptedWithoutReceipt|nonzeroReturn|returnedWithId|returnedWithoutId)");
    private static final Set<String> TEXT = words("detail message msg rawMessage rawDetail unknown note tipsTitle tipsDesc offlineMessage");
    private static final Pattern NUMBER = Pattern.compile("-?(?:0|[1-9][0-9]{0,19})(?:\\.[0-9]{1,20})?(?:[eE][+-]?[0-9]{1,3})?");
    private static final Pattern CODE_NUMBER = Pattern.compile("-?[0-9]{1,9}");
    private static final Pattern VERSION = Pattern.compile("[0-9]{1,5}(?:\\.[0-9]{1,5}){1,3}(?:-(?:alpha|beta|rc|debug)(?:\\.[0-9]{1,4})?)?");
    private static final Pattern ACTION = Pattern.compile("(?:send_(?:group|private|forward)_msg|send_msg|"
            + "get_(?:login_info|group_member_info|group_list|group_info|friend_list|status|version_info|msg|forward_msg|stranger_info|group_msg_history|message_images|message_videos)|"
            + "fetch_custom_face_detail|set_msg_emoji_like|set_online_status|mark_(?:msg|group_msg|private_msg)_as_read|"
            + "send_poke|set_group_reaction|get_ptt_text|get_record_text|fetch_ptt_text|"
            + "delete_msg|group_poke|friend_poke|set_group_ban|msf_status_(?:[0-9]|disconnected))(?::r(?:c)?-?[0-9]{1,9})?");
    private static final Pattern NOTICE = Pattern.compile("(?:下线通知[：:] ?)?(?:你的|您的|你|您)?(?:账号|帐号)?(?:当前)?登录(?:状态)?(?:已)?失效(?:[，,。 ]+请重新登录)?[。.!！]?|下线通知|请重新登录[。.!！]?|登录成功|登录失败|连接超时|网络连接失败|登录已过期|登录态失效|已下线|原因未知|未知");
    private static final Pattern DIAGNOSTIC = Pattern.compile("(?:(?:duration_ms|retcode|code|result|status|count|msfStatus|errno|http_status)=-?[0-9]{1,9})(?: (?:duration_ms|retcode|code|result|status|count|msfStatus|errno|http_status)=-?[0-9]{1,9}){0,7}|(?:HTTP(?:/[12](?:\\.[01])?)? )?[1-5][0-9]{2}(?: (?:Bad Request|Unauthorized|Forbidden|Not Found|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout))?|(?:connect )?(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT)(?: 127\\.0\\.0\\.1:[0-9]{1,5})?");
    private static final Pattern MIXED = Pattern.compile("(?i)bearer\\s|cookie|token\\s*[:=]|pass(?:word|wd)|secret|api[-_ ]?key|sk-|ticket\\s*[:=]|authorization|qrcode|https?://|[\\r\\n]|prompt|聊天|正文|二维码|密钥|票据|\\[CQ:");
    private static final Pattern TIMESTAMP = Pattern.compile("^\\[?([0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})?|[0-9]{13})\\]? +");
    private static final Pattern LOGIN = Pattern.compile("(LOGIN_OK source=(?:qr-or-quick|password-or-native|user-logged-in|qr|quick|native) uin=)([0-9]{1,20})(?: uid=([A-Za-z0-9_-]{1,64}…?))?");
    private static final Pattern LOG = Pattern.compile("ONEBOT_READY http=[0-9]{1,5} ws=[0-9]{1,5}|MSF onMSFStatusChange [0-9]|(?:AGENT|BILI_WORKER)_EXIT code=(?:null|-?[0-9]{1,3}) signal=(?:null|SIG(?:TERM|KILL|INT|ABRT|SEGV))|(?:AGENT|BILI_WORKER)_STARTED pid=[0-9]{1,7}|AGENT_CONSOLE_WATCHDOG_FAIL code=[0-9]{1,3} count=[0-9]{1,6}|QQ_SESSION_END action=(?:kicked_offline|sso_ticket_revoked) phase=(?:kicked-offline|token-expired|waiting-manual-login) \\(waiting for user\\)|login-connected|login-disconnected|logged-out|startup/session ok|listener registered|connect called|quick-login accepted|CONSOLE_READY after=\\+[0-9]{1,6}s");
    private static final Pattern KICK = Pattern.compile("NATIVE_KICKED_OFFLINE event received(?: title=\"(?:下线通知)?\" desc=\"([^\"]{1,100})\" sameDevice=(?:true|false|undefined|[01]) appId=[0-9]{0,10} kickType=[0-9]{0,4})?");

    private final Mac mac;
    private final long from, to;
    private final String segment;
    int filtered;
    boolean timeOnly;
    long at;
    String eventCode;
    boolean noResource, noOperations, terminalTextFiltered;

    EvidenceRedactor(long from, long to, String segment) throws GeneralSecurityException {
        this.from = from;
        this.to = to;
        this.segment = segment;
        byte[] key = new byte[32];
        new SecureRandom().nextBytes(key);
        mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        Arrays.fill(key, (byte) 0);
    }

    String alias(String value) {
        if (value.isEmpty()) return "";
        byte[] hash = mac.doFinal(value.getBytes(StandardCharsets.UTF_8));
        StringBuilder out = new StringBuilder("anon-");
        for (int i = 0; i < 12; i++) {
            out.append(Character.forDigit((hash[i] >> 4) & 15, 16)).append(Character.forDigit(hash[i] & 15, 16));
        }
        return out.toString();
    }

    static final class Skip extends Exception {
        final String reason;
        Skip(String reason) { super(reason, null, false, false); this.reason = reason; }
    }

    static long epoch(Object raw) {
        if (raw == null || raw instanceof Map || raw instanceof List) return -1;
        String value = raw.toString();
        if (value.length() > 40) return -1;
        try { return Long.parseLong(value); } catch (NumberFormatException ignored) { }
        try { return Instant.parse(value).toEpochMilli(); } catch (DateTimeParseException | ArithmeticException ignored) { return -1; }
    }

    private static long timestamp(Map<String, Object> raw) {
        for (String name : CLOCK_ORDER) if (raw.containsKey(name)) return epoch(raw.get(name));
        return -1;
    }
    private static final String[] CLOCK_ORDER = {"tsWall", "at", "capturedAt", "occurredAt", "timestamp", "ts", "time", "windowEndAt", "observedAt"};

    /** The project parser is recursive. Reject pathological nesting before entering it. */
    static Map<String, Object> parse(String text) throws Skip {
        int depth = 0;
        boolean quoted = false;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (quoted && c == '\\') i++;
            else if (c == '"') quoted = !quoted;
            else if (!quoted && (c == '{' || c == '[')) {
                if (++depth > 32) throw new Skip("depth_limit");
            } else if (!quoted && (c == '}' || c == ']')) depth--;
        }
        try {
            Map<String, Object> obj = BotConfigJson.asObject(BotConfigJson.parse(text));
            if (obj != null) return obj;
        } catch (IllegalArgumentException ignored) { }
        throw new Skip("malformed_json");
    }

    private void checkTime(long time) throws Skip {
        at = time;
        if (at < 0) throw new Skip("no_timestamp");
        if (at < from || at > to) throw new Skip("out_of_range");
    }

    String project(String text, long line, String source, boolean log) throws Skip {
        filtered = 0;
        timeOnly = !segment.isEmpty();
        eventCode = "";
        noResource = noOperations = terminalTextFiltered = false;
        if (log) return log(text, source.startsWith("logs/container.log"));
        Map<String, Object> raw = parse(text);
        checkTime(timestamp(raw));
        if (timeOnly) {
            Object s = raw.get("loginSegmentId");
            if (s != null && !"".equals(s.toString()) && !"null".equals(s.toString())) {
                if (!segment.equals(s)) throw new Skip("different_segment");
                timeOnly = false;
            }
        }
        eventCode = raw.get("code") instanceof String ? (String) raw.get("code") : "";
        Map<String, Object> safe = select(raw, "", source.startsWith("health/flow-") ? eventCode : "");
        if ("TRAFFIC_MINUTE".equals(eventCode)) {
            noResource = !(safe.get("resource") instanceof Map) || ((Map<?, ?>) safe.get("resource")).isEmpty();
            noOperations = !(safe.get("operationResults") instanceof Map);
        }
        if (safe.keySet().stream().allMatch(CLOCKS::contains)) throw new Skip("no_safe_fields");
        if ("cache/monitor-events.jsonl".equals(source) && !"2".equals(String.valueOf(safe.get("v")))) {
            safe.put("_legacy", true);
        }
        safe.put("_line", line);
        if (!segment.isEmpty()) safe.put("_segmentScope", timeOnly ? "time_only" : "matched");
        if (filtered != 0) safe.put("_filteredFields", filtered);
        return json(safe);
    }

    private static boolean number(Object value) {
        return !(value instanceof String) && !(value instanceof Map) && !(value instanceof List)
                && NUMBER.matcher(value.toString()).matches() && Double.isFinite(Double.parseDouble(value.toString()));
    }

    private Map<String, Object> select(Map<String, Object> raw, String parent, String code) throws Skip {
        Map<String, Object> out = new LinkedHashMap<>();
        boolean aggregate = "snapshot".equals(parent) && ("FLOW_MINUTE".equals(code) || "FLOW_15M".equals(code));
        boolean flow = aggregate || ("snapshot".equals(parent) && ("FLOW_STAGE".equals(code) || "FLOW_WINDOW".equals(code)));
        for (Map.Entry<String, Object> field : raw.entrySet()) {
            String k = field.getKey();
            Object v = field.getValue();
            Map<String, Object> map = BotConfigJson.asObject(v);
            Object safe = null;
            if (map != null) {
                if (CHILDREN.contains(k) || "actionCounts".equals(k) || "nativeRejects".equals(k)) {
                    // Only a flow record's direct snapshot may use the flow projection.
                    safe = select(map, k, parent.isEmpty() && "snapshot".equals(k) ? code : "");
                }
            } else if (v instanceof List) {
                if ("last5mTimeline".equals(k) || "topActions60m".equals(k) || "topRejects60m".equals(k)) {
                    List<Object> rows = new ArrayList<>();
                    for (Object item : (List<?>) v) {
                        Map<String, Object> sub = BotConfigJson.asObject(item);
                        if (sub == null || ("last5mTimeline".equals(k) && (timestamp(sub) < from || timestamp(sub) > to))) { filtered++; continue; }
                        rows.add(select(sub, k, ""));
                    }
                    safe = rows;
                }
            } else {
                String s = v.toString();
                if (!(v instanceof String) && "null".equals(s)) {
                    if (NUMBERS.contains(k) || CODES.contains(k) || FLAGS.contains(k)) out.put(k, null);
                    continue;
                }
                if (!(v instanceof String || v instanceof Boolean) && !number(v)) throw new Skip("malformed_json");
                boolean numeric = !(v instanceof String || v instanceof Boolean);
                if ("actionCounts".equals(parent) || "nativeRejects".equals(parent)) {
                    if (ACTION.matcher(k).matches() && numeric) safe = v;
                } else if (aggregate && numeric && (FLOW.contains(k) || FLOW_GAUGES.contains(k))) safe = v;
                else if (flow && numeric && FLOW_NUM.contains(k)) safe = v;
                else if (flow && ("stage".equals(k) || "trigger".equals(k))) {
                    if ("FLOW_STAGE".equals(code) && "stage".equals(k) && FLOW.contains(s)) safe = s;
                    if ("FLOW_WINDOW".equals(code) && "trigger".equals(k) && (FLOW.contains(s) || WINDOW_REASONS.contains(s))) safe = s;
                } else if (flow && "resourceGap".equals(k) && v instanceof Boolean) safe = v;
                else if ("evidenceRef".equals(k) && SAFE_REF.matcher(s).matches()) safe = s;
                else if (IDS.contains(k) && !(v instanceof Boolean)) safe = alias(s);
                else if (CLOCKS.contains(k) && epoch(v) >= 0) safe = v;
                else if (NUMBERS.contains(k) && numeric) safe = v;
                else if (FLAGS.contains(k) && v instanceof Boolean) safe = v;
                else if ("quickFlag".equals(k) && s.matches("enabled|disabled|absent|non_boolean|mixed|unknown")) safe = s;
                else if ("nativeEntry".equals(k) && s.matches("method_return|quick_callback|login_callback")) safe = s;
                else if ("snapshot".equals(parent) && "QUICK_LOGIN_OBSERVATION".equals(eventCode) && "point".equals(k) && s.matches("T[0-5]|watchdog")) safe = s;
                else if ("gap".equals(k) && s.matches("locality_unverified|read_busy")) safe = s;
                else if ("bridgeClose".equals(k) && s.matches("returned|error|unavailable|unknown")) safe = s;
                else if ("candidateCount".equals(k) && numeric && s.matches("[0-9]{1,4}")) safe = v;
                else if ("listResult".equals(k) && s.matches("-[0-9]{1,9}|[0-9]{1,4}")) safe = s;
                else if (("cachedCanQuickLogin".equals(k) || "targetBound".equals(k)) && v instanceof Boolean) safe = v;
                else if (("firstType".equals(k) || "secondType".equals(k)) && s.matches("omitted|undefined|null|boolean|number|string|bigint|symbol|object|function")) safe = s;
                else if ("secondContent".equals(k) && s.matches("empty|blank|filtered|literal")) safe = s;
                else if ("codeField".equals(k) && s.matches("argument|code|errCode|result")) safe = s;
                else if ("MSF_SSO_ERR".equals(eventCode) && "msfDescription".equals(k) && MSF_TEXT.contains(s)) safe = s;
                else if ("MSF_STATUS_CHANGE".equals(eventCode) && "changeReasonType".equals(k) && numeric && s.matches("-?[0-9]{1,4}")) safe = v;
                else if ("quickRecord".equals(k) && s.matches("unknown|eligible|missing|not_eligible|ambiguous|mismatch|read_error|read_timeout|unavailable")) safe = s;
                else if ("quickStage".equals(k) && s.matches("idle|local_stop|waiting_channel|channel_timeout|reading_list|cancelled|not_submitted|unavailable|submitted|accepted|unconfirmed|rejected|exception|verification|identity_rejected|authenticated")) safe = s;
                else if (CODES.contains(k)) {
                    if (CODE_NUMBER.matcher(s).matches() || KNOWN_CODES.contains(s)) safe = v;
                    else { safe = alias(s); filtered++; }
                } else if ("msfStatus".equals(k) && s.matches("[0-9]?")) safe = s;
                else if ("notice".equals(parent) && ("kickType".equals(k) || "appId".equals(k)) && s.matches("[0-9]{1,10}")) safe = s;
                else if ("evidence".equals(k)) {
                    if ("observed".equals(s) || "inferred".equals(s) || "unknown".equals(s)) safe = s;
                } else if (ENUM_KEYS.contains(k) && ENUM.contains(s)) safe = s;
                else if ("source".equals(k)) { safe = alias(s); filtered++; }
                else if (("action".equals(k) || "key".equals(k)) && ACTION.matcher(s).matches()) safe = s;
                else if ("version".equals(k) && VERSION.matcher(s).matches()) safe = s;
                else if (TEXT.contains(k) && v instanceof String) {
                    if (MIXED.matcher(s).find()) {
                        // A parsed terminal record has an independently usable clock and code.
                        // Discard the entire risky field, never a substring of its contents.
                        if (!"KICKED_OFFLINE".equals(eventCode) && !"TOKEN_EXPIRED".equals(eventCode)
                                && !"SSO_TICKET_STORM_OFFLINE".equals(eventCode)) throw new Skip("mixed_risk");
                        terminalTextFiltered = true;
                    } else if (diagnostic(s)) safe = s;
                    else if (s.isEmpty()) continue;
                }
            }
            if (safe == null) filtered++;
            else out.put(k, safe);
        }
        return out;
    }

    static String version(Object text) {
        return text instanceof String && VERSION.matcher((String) text).matches() ? (String) text : "unknown";
    }

    private static boolean diagnostic(String s) {
        return s.length() <= 512 && (NOTICE.matcher(s).matches() || DIAGNOSTIC.matcher(s).matches()
                || KNOWN_CODES.contains(s) || PHRASES.contains(s) || s.equals("本机 OneBot 服务就绪")
                || s.equals("收到 QQ 下线通知，未提供提示正文") || DELIVERY.matcher(s).matches() || DIAGNOSTIC_FLAGS.matcher(s).matches());
    }

    private String log(String text, boolean localClock) throws Skip {
        Matcher stamp = TIMESTAMP.matcher(text);
        if (!stamp.find()) throw new Skip("no_timestamp");
        String clock = stamp.group(1);
        long time = epoch(clock);
        if (time < 0 && localClock) {
            try { time = LocalDateTime.parse(clock.replace(' ', 'T')).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli(); }
            catch (DateTimeParseException ignored) { }
        }
        checkTime(time);
        String rest = text.substring(stamp.end());
        String prefix = text.substring(0, stamp.end());
        if (rest.startsWith("[LOG] ")) { prefix += "[LOG] "; rest = rest.substring(6); }
        if (MIXED.matcher(rest).find()) throw new Skip("mixed_risk");
        if (rest.matches("LOGIN_OK source=(?:qr-or-quick|password-or-native|user-logged-in|qr|quick|native)")) return text;
        Matcher login = LOGIN.matcher(rest);
        if (login.matches()) return prefix + login.group(1) + alias(login.group(2)) + (login.group(3) == null ? "" : " uid=" + alias(login.group(3)));
        Matcher kick = KICK.matcher(rest);
        if (kick.matches() && (kick.group(1) == null || NOTICE.matcher(kick.group(1)).matches())) return text;
        if (LOG.matcher(rest).matches() || diagnostic(rest)) return text;
        throw new Skip("unsafe_log");
    }

    // Compact single-line encoder for projected values only. BotConfigJson.write pretty-prints
    // and allocates a 256 KiB builder per call; avoid that on each high-frequency sample.
    static String json(Object value) {
        StringBuilder b = new StringBuilder(256);
        append(b, value);
        return b.toString();
    }

    private static void append(StringBuilder b, Object value) {
        if (value instanceof Map) {
            b.append('{');
            for (Map.Entry<?, ?> e : ((Map<?, ?>) value).entrySet()) {
                if (b.charAt(b.length() - 1) != '{') b.append(',');
                append(b, e.getKey()); b.append(':'); append(b, e.getValue());
            }
            b.append('}');
        } else if (value instanceof List) {
            b.append('[');
            for (Object item : (List<?>) value) {
                if (b.charAt(b.length() - 1) != '[') b.append(',');
                append(b, item);
            }
            b.append(']');
        } else if (value instanceof String) {
            b.append('"');
            String s = (String) value;
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                if (c == '"' || c == '\\') b.append('\\');
                if (c < 32) throw new IllegalArgumentException("unexpected control character");
                b.append(c);
            }
            b.append('"');
        } else b.append(value);
    }
}
