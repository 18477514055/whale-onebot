package com.whaleonebot.ui;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * [layer: shell-android] 全栈故障、下线档案与错误码观测台纯逻辑引擎（v1.2.26）。
 *
 * <p>零 Android SDK / 零 {@code org.json} 依赖（复用仓内 {@link BotConfigJson}），
 * 可直接运行于纯 JVM 单测，并同时服务于本机专页、远程 P2P RPC 序列化与双轨诊断包生成。
 *
 * <p>严格遵循 Q1–Q16 拍板规范：
 * <ul>
 *   <li>向下兼容旧版 {@code events-*.jsonl}：自动跳过高频收发与心跳采样噪音行；</li>
 *   <li>测试观测（Q2/Q7）：未定案错误码打标 {@code experimental=true}，汇总 5 分钟伴随现象与人工校准统计，绝不擅自编造归因；</li>
 *   <li>原生登录与业务就绪分列，记录跨度不等同于持续在线；</li>
 *   <li>人工标注独立追加，不改变机器记录或时长。</li>
 * </ul>
 */
public final class HealthArchiveEngine {

    public static final String LABEL_TRUE_OFFLINE = "true_offline";
    public static final String LABEL_SILENT_NO_REPLY = "silent_no_reply";
    public static final String LABEL_FALSE_ALARM = "false_alarm";
    public static final String LABEL_MANUAL_OP = "manual_op";
    public static final String LABEL_DELIVERY_OBSERVED = "delivery_observed";
    public static final String LABEL_DELIVERY_NOT_SEEN = "delivery_not_seen";

    public static final String DOMAIN_QQ_AUTH = "qq_auth";
    public static final String DOMAIN_QQ_CHAT = "qq_chat";
    public static final String DOMAIN_PROCESS = "process";
    public static final String DOMAIN_PLATFORM = "platform";
    public static final String DOMAIN_AGENT = "agent";
    public static final String DOMAIN_SYSTEM = "system";

    public static final String ATTR_EXTERNAL = "external";
    public static final String ATTR_INTERNAL = "internal";
    public static final String ATTR_MANUAL = "manual";
    public static final String ATTR_UNKNOWN = "unknown";

    public static final String SEV_FATAL = "fatal";
    public static final String SEV_WARN = "warn";
    public static final String SEV_OBSERVE = "observe";
    public static final String SEV_INFO = "info";

    private static final long DAY_MS = 24L * 3600_000L;

    private static final Set<String> NOISE_CODES = new HashSet<String>(Arrays.asList(
            "INBOUND_BATCH", "INBOUND_MESSAGE", "INBOUND_PROCESSED",
            "OUTBOUND_ATTEMPT", "OUTBOUND_OK", "PROBE_OK",
            "SELFCHECK_SAMPLE", "TRAFFIC_MINUTE"
    ));

    private HealthArchiveEngine() { }

    // ================================================================ 1. 元数据双语字典（Q5）

    public static final class Meta {
        public final String titleZh;
        public final String domain;
        public final String severity;
        public final String attribution;
        public final boolean experimental;
        public final boolean isOfflineEvent;
        public final boolean isErrorEvent;
        public final String adviceZh;

        Meta(String titleZh, String domain, String severity, String attribution,
             boolean experimental, boolean isOfflineEvent, boolean isErrorEvent, String adviceZh) {
            this.titleZh = titleZh;
            this.domain = domain;
            this.severity = severity;
            this.attribution = attribution;
            this.experimental = experimental;
            this.isOfflineEvent = isOfflineEvent;
            this.isErrorEvent = isErrorEvent;
            this.adviceZh = adviceZh;
        }
    }

    public static Meta metaOf(String code, String rawDetail, String src) {
        String c = nz(code);
        switch(c) {
            case "SESSION_SAMPLE_GAP":return review("登录采样间隔异常",DOMAIN_PROCESS,"检查休眠、进程停顿或时钟变化，不计作下线。");
            case "TICKET_TRAFFIC_PENDING":return review("票据报错后尚未见收发恢复",DOMAIN_QQ_AUTH,"请对照同段后续入站与发送记录。这个提醒不会结束会话。");
            case "TICKET_INBOUND_RESUMED": case "TICKET_OUTBOUND_RESUMED":
                return new Meta(c.contains("INBOUND")?"票据异常后收到消息":"票据异常后有成功出站记录",DOMAIN_QQ_CHAT,SEV_INFO,ATTR_UNKNOWN,false,false,false,"单条收发不能证明持续在线或对端送达。");
            case "FD_PRESSURE":return review("文件描述符占用偏高",DOMAIN_PROCESS,"查看登录详情中的 FD 峰值与进程上限，单个高点不能证明泄漏。");
            case "LOOP_DELAY_HIGH":return review("协议事件循环采样延迟偏高",DOMAIN_PROCESS,"比较同段队列积压与采样时间，不能当作网络延迟。");
            case "STORAGE_LOW":return review("可用存储空间偏低",DOMAIN_PROCESS,"先备份资料并检查设备剩余空间，不要清除应用数据。");
            case "WRITER_BACKLOG":case "WRITER_DEGRADED":case "EVENT_DROPPED_SAMPLE":case "PLATFORM_SAMPLE_MISSING":
                return review("监测写入或采样需要核对",DOMAIN_PROCESS,"检查存储空间、未确认批次和缺失时段。缺测不是零流量。");
            case "MSF_FLAP_STORM_OBSERVED":case "MSF_ZERO_SUSTAINED":case "PROBE_FAIL":case "PROBE_FAIL_SUPPRESSED":
                return review("QQ 连接波动或探测异常",DOMAIN_QQ_AUTH,"请对照实际收发和后续状态，单次探测不能确认下线。");
            case "EGRESS_IP_CHANGED":case "EGRESS_IP_FLAP":case "EGRESS_PROBE_FAILED":
                return review("网络出口观测变化",DOMAIN_SYSTEM,"检查网络切换或探测服务。出口探测不等同于 QQ 的连接路径。");
            case "QQ_REPLY_PATH_SUSPECTED":case "OUTBOUND_FAIL_STREAK":case "POST_WAKE_SILENT_OFFLINE":
                return review("收发链路待核对",DOMAIN_QQ_CHAT,"分别核对消息触发、模型调用、发送返回和对端是否收到。不要盲目补发。");
            case "COMPONENT_RESTART_SKIPPED":case "COMPONENT_HANG_SKIPPED":case "LOCAL_FREEZE_AWAITING_USER":
                return review("组件恢复未执行",DOMAIN_PROCESS,"查看对应组件、保活配置与最近心跳。不要重复重启。");
            case "APPID_VERSION_MISMATCH":case "CONSISTENCY_WARN":case "ONEBOT_AUTH_FAILED":
                return review("运行环境或接入校验异常",DOMAIN_PROCESS,"对照组件版本、身份校验和本地交接记录，不要在反馈中附凭据。");
            case "BILI_CONNECTION_CHANGED":case "DOUYIN_CONNECTION_CHANGED":
                return review(c.startsWith("BILI")?"B 站连接或授权待核对":"抖音连接或授权待核对",DOMAIN_PLATFORM,"在平台页核对账号和网络，断开不等于凭据失效。");
            case "BILI_VERIFIED_AGAIN":case "DOUYIN_VERIFIED_AGAIN":
                return new Meta(c.startsWith("BILI")?"B 站再次通过核验":"抖音再次通过核验",DOMAIN_PLATFORM,SEV_INFO,ATTR_UNKNOWN,false,false,false,"只表示本次采样状态。");
            case "LOGIN_FAILURE_UNATTRIBUTED":return review("未归属的登录失败回调",DOMAIN_QQ_AUTH,"没有本次操作标识，不能计作新的快登尝试。");
            case "AGENT_PLUGIN_FAIL":case "AGENT_INCIDENT":return review("核心运行记录待核对",DOMAIN_AGENT,"在平台与核心中按模型、工具或插件查看详情。");
        }
        if ("KICKED_OFFLINE".equals(c)) {
            return new Meta("QQ 下线记录", DOMAIN_QQ_AUTH, SEV_FATAL, ATTR_UNKNOWN,
                    false, true, true, "请核对原始平台通知；此处不推断触发原因，需要时手动获取二维码。");
        }
        if ("TOKEN_EXPIRED".equals(c)) {
            return new Meta("QQ 会话失效记录", DOMAIN_QQ_AUTH, SEV_FATAL, ATTR_UNKNOWN,
                    false, true, true, "请核对登录状态和原始通知。");
        }
        if ("SSO_TICKET_STORM_OFFLINE".equals(c)) {
            return new Meta("QQ 连续票据错误达到会话停止条件", DOMAIN_QQ_AUTH, SEV_WARN, ATTR_UNKNOWN,
                    false, false, true, "见连续票据错误和最后收发时间；平台原因待核对。");
        }
        if ("QR_SESSION_FAILED".equals(c)) {
            return new Meta("扫码授权未完成", DOMAIN_QQ_AUTH, SEV_WARN, ATTR_UNKNOWN,
                    false, false, true, "请核对扫码结果和客户端提示。");
        }
        if ("QQ_PROCESS_STOPPED_AWAITING_USER".equals(c)) {
            return new Meta("QQ 进程按设计停止，等待人工登录", DOMAIN_PROCESS, SEV_INFO, ATTR_INTERNAL,
                    false, false, false, "这是对本次会话故障的本地处理动作；不是新增的一次异常崩溃或掉线。");
        }
        if ("VERIFY_REQUIRED".equals(c)) {
            return new Meta("QQ 登录待验证", DOMAIN_QQ_AUTH, SEV_WARN, ATTR_UNKNOWN,
                    false, false, false, "请打开 QQ 页核对验证提示。");
        }
        if ("MANUAL_LOGIN_REQUIRED".equals(c)) {
            return new Meta("QQ 等待人工登录", DOMAIN_QQ_AUTH, SEV_WARN, ATTR_UNKNOWN,
                    false, false, false, "请在启动页核对登录选项。");
        }
        if ("QUICK_LOGIN_OBSERVATION".equals(c)) {
            return new Meta("QQ 快登记录观测", DOMAIN_QQ_AUTH, SEV_INFO, ATTR_UNKNOWN,
                    false, false, false, "列表只反映读取时的本机记录。未读取不代表不可快登，匹配也不代表登录成功。");
        }
        if ("QUICK_LOGIN_STAGE".equals(c)) {
            return new Meta("QQ 手动快登进度", DOMAIN_QQ_AUTH, SEV_INFO, ATTR_UNKNOWN,
                    false, false, false, "受理不代表上线，请核对同次登录的身份确认结果。");
        }
        if ("QUICK_LOGIN_FAILED".equals(c) || "PASSWORD_LOGIN_FAILED".equals(c)) {
            return new Meta("QUICK_LOGIN_FAILED".equals(c) ? "QQ 免扫码快登失败" : "QQ 账密登录失败",
                    DOMAIN_QQ_AUTH, SEV_WARN, ATTR_UNKNOWN, false, false, true,
                    "请核对本次登录返回和当前登录状态。");
        }
        if ("SSO_ANOMALY_OBSERVED".equals(c)) {
            return new Meta("[测试观测] 捕获底层 SSO 异常码", DOMAIN_QQ_AUTH, SEV_OBSERVE, ATTR_UNKNOWN,
                    true, false, true, "请核对同一次观测的后续收发记录。");
        }
        if ("SSO_ANOMALY_FOLLOWUP".equals(c)) {
            return new Meta("[测试观测] 5 分钟伴随现象汇总", DOMAIN_QQ_AUTH, SEV_OBSERVE, ATTR_UNKNOWN,
                    true, false, false, "请对照观测窗口内的收发计数。");
        }
        if ("MSF_SSO_ERR".equals(c)) {
            return new Meta("[测试观测] MSF 会话错误记录",
                    DOMAIN_QQ_AUTH, SEV_OBSERVE, ATTR_UNKNOWN,
                    true, false, true, "测试观测阶段不强行归因；请结合伴随现象与实际收发状态按需人工标注。");
        }
        if ("MSF_STATUS_CHANGE".equals(c)) {
            return new Meta("MSF 长连接状态变化", DOMAIN_QQ_AUTH, SEV_INFO, ATTR_UNKNOWN,
                    false, false, false, "请核对连接状态和消息时间线。");
        }
        if ("SILENT_NO_REPLY".equals(c)) {
            return new Meta("本窗口有入站、无成功出站记录", DOMAIN_QQ_CHAT, SEV_WARN, ATTR_UNKNOWN,
                    false, false, false, "请分开核对处理、提交和协议返回记录。");
        }
        if ("INBOUND_STALL_SUSPECT".equals(c)) {
            return new Meta("本窗口无入站记录", DOMAIN_QQ_CHAT, SEV_WARN, ATTR_UNKNOWN,
                    false, false, false, "请与手机 QQ 的同期消息对照。");
        }
        if ("SILENCE_NONE".equals(c)) {
            return new Meta("本窗口有入站和出站记录", DOMAIN_QQ_CHAT, SEV_INFO, ATTR_UNKNOWN,
                    false, false, false, "送达情况需另行核对。");
        }
        if ("QUIET_IDLE".equals(c)) {
            return new Meta("本窗口无入站和出站记录", DOMAIN_QQ_CHAT, SEV_INFO, ATTR_UNKNOWN,
                    false, false, false, "请核对记录覆盖范围。");
        }
        if ("OUTBOUND_FAIL".equals(c)) {
            return new Meta("QQ 发送调用报错", DOMAIN_QQ_CHAT, SEV_WARN, ATTR_UNKNOWN,
                    false, false, true, "请核对本次提交、协议返回、消息 ID 和回显。送达情况另查。");
        }
        if ("OUTBOUND_BLOCKED".equals(c)) {
            return new Meta("QQ 出站拦截记录", DOMAIN_QQ_CHAT, SEV_WARN, ATTR_UNKNOWN,
                    false, false, true, "请核对本次出站操作与拦截记录。");
        }
        if ("LOCAL_FREEZE".equals(c)) {
            return new Meta("容器心跳停更", DOMAIN_PROCESS, SEV_FATAL, ATTR_UNKNOWN,
                    false, false, true, "请查看最后心跳时间与进程记录。");
        }
        if ("LOCAL_FREEZE_CLEARED".equals(c)) {
            return new Meta("容器心跳恢复更新", DOMAIN_PROCESS, SEV_INFO, ATTR_UNKNOWN,
                    false, false, false, "本地心跳恢复更新。");
        }
        if ("BOT_EXIT_ABNORMAL".equals(c)) {
            return new Meta("QQ 进程异常退出", DOMAIN_PROCESS, SEV_FATAL, ATTR_UNKNOWN,
                    false, false, true, "请核对退出码和系统进程记录。");
        }
        if ("AGENT_EXIT_ABNORMAL".equals(c)) {
            return new Meta("主 Agent 运行端异常退出", DOMAIN_PROCESS, SEV_WARN, ATTR_UNKNOWN,
                    false, false, true, "请核对退出码及后续启动记录。");
        }
        if ("WATCHDOG_FUSE_TRIPPED".equals(c)) {
            return new Meta("保活闹钟触发当日熔断", DOMAIN_PROCESS, SEV_FATAL, ATTR_INTERNAL,
                    false, false, true, "请核对当日拉起次数及配置上限。");
        }
        if ("WATCHDOG_QUICK_RESTART".equals(c) || "WATCHDOG_WAKE".equals(c)
                || "WATCHDOG_NOTIFY_OFFLINE".equals(c) || "CONSOLE_WATCHDOG_RESTART".equals(c)) {
            String t = "WATCHDOG_QUICK_RESTART".equals(c) ? "有限模式触发免扫码重拉"
                    : ("WATCHDOG_WAKE".equals(c) ? "触发温和唤醒会话"
                    : ("CONSOLE_WATCHDOG_RESTART".equals(c) ? "控制台看门狗重启 Agent" : "看门狗放弃自愈并通知人工"));
            return new Meta(t, DOMAIN_PROCESS, "WATCHDOG_NOTIFY_OFFLINE".equals(c) ? SEV_FATAL : SEV_WARN,
                    ATTR_INTERNAL, false, false, !"WATCHDOG_WAKE".equals(c),
                    "可展开前后 5 分钟的伴随记录。");
        }
        if ("USER_STOP_QQ".equals(c) || "USER_START_QQ".equals(c)) {
            return new Meta("USER_STOP_QQ".equals(c) ? "用户手动关闭 QQ" : "用户手动打开 QQ",
                    DOMAIN_PROCESS, SEV_INFO, ATTR_MANUAL, false, false, false,
                    "属于人工主动操作记录，已归入「人工操作」分类。");
        }
        if ("BILI_SESSION_EXPIRED".equals(c) || "BILI_ERROR".equals(c)) {
            return new Meta("BILI_SESSION_EXPIRED".equals(c) ? "B 站登录状态待核对" : "B 站运行报错",
                    DOMAIN_PLATFORM, SEV_WARN, ATTR_UNKNOWN, false, false, true, "请前往 B 站账号页核对登录状态。");
        }
        if ("DOUYIN_SESSION_EXPIRED".equals(c) || "DOUYIN_ERROR".equals(c)) {
            return new Meta("DOUYIN_SESSION_EXPIRED".equals(c) ? "抖音登录状态待核对" : "抖音运行报错",
                    DOMAIN_PLATFORM, SEV_WARN, ATTR_UNKNOWN, false, false, true, "请前往抖音页核对登录状态。");
        }
        if ("AGENT_LLM_FAIL".equals(c)) {
            return new Meta("AI 模型调用报错", DOMAIN_AGENT, SEV_WARN, ATTR_UNKNOWN,
                    false, false, true, "请核对模型调用记录与原始返回。");
        }
        if ("AGENT_TOOL_FAIL".equals(c)) {
            return new Meta("AI 工具执行报错", DOMAIN_AGENT, SEV_WARN, ATTR_UNKNOWN,
                    false, false, true, "请展开详情查看具体工具名与报错信息。");
        }
        if ("AGENT_MEMORY_ERR".equals(c)) {
            return new Meta("长期记忆处理报错", DOMAIN_AGENT, SEV_WARN, ATTR_UNKNOWN,
                    false, false, true, "请核对本次记忆操作及返回记录。");
        }
        if ("AGENT_SEND_BLOCKED".equals(c) || "AGENT_SEND_FAIL".equals(c)) {
            return new Meta("AGENT_SEND_BLOCKED".equals(c) ? "Agent 出站拦截记录" : "Agent 发送调用报错",
                    DOMAIN_AGENT, SEV_WARN, ATTR_UNKNOWN, false, false, true, "请分别核对提交与协议返回记录。");
        }
        if ("CONFIG_CHANGED".equals(c)) {
            return new Meta("保活/监测配置参数已变更", DOMAIN_SYSTEM, SEV_INFO, ATTR_UNKNOWN,
                    false, false, false, "参数变更已留痕，历史对比请以此时间点为界。");
        }
        if ("SELFCHECK_FLIP".equals(c)) {
            return new Meta("系统保活自检项状态变化", DOMAIN_SYSTEM, SEV_WARN, ATTR_UNKNOWN,
                    false, false, false, "请查看自检项的前后状态。");
        }
        if ("LOGIN_OK".equals(c) || "LOGIN_OBSERVATION_END".equals(c)) {
            return new Meta("LOGIN_OK".equals(c) ? "QQ 原生登录成功" : "本次登录观测结束",
                    DOMAIN_QQ_AUTH, SEV_INFO, ATTR_UNKNOWN, false, false, false, "请另查协议和业务就绪记录。");
        }
        if ("HISTORICAL_RECORD".equals(c)) {
            return new Meta("历史摘要记录", DOMAIN_SYSTEM, SEV_INFO, ATTR_UNKNOWN, false, false, false, "请核对原事件及来源。");
        }
        if ("ONLINE_SEGMENT_START".equals(c) || "ONLINE_SEGMENT_END".equals(c) || "BOOT".equals(c)) {
            String t = "ONLINE_SEGMENT_START".equals(c) ? "业务就绪段开始"
                    : ("ONLINE_SEGMENT_END".equals(c) ? "业务就绪段结束" : "容器健康基座启动");
            return new Meta(t, DOMAIN_SYSTEM, SEV_INFO, ATTR_UNKNOWN, false, false, false, "生命周期基线记录。");
        }
        String fallbackDomain = "agent".equals(src) ? DOMAIN_AGENT : DOMAIN_SYSTEM;
        return new Meta(c.isEmpty() ? "未命名事件" : ("观测事件 · " + c), fallbackDomain, SEV_INFO, ATTR_UNKNOWN,
                false, false, false, "可展开原始参数或导出诊断包供 AI 进一步排查。");
    }

    private static Meta review(String title,String domain,String action) {
        return new Meta(title,domain,SEV_WARN,ATTR_UNKNOWN,false,false,false,action);
    }

    public static String domainLabel(String domain) {
        if (DOMAIN_QQ_AUTH.equals(domain)) return "QQ 登录";
        if (DOMAIN_QQ_CHAT.equals(domain)) return "静默/发送";
        if (DOMAIN_PROCESS.equals(domain)) return "进程/容器";
        if (DOMAIN_PLATFORM.equals(domain)) return "B站/抖音";
        if (DOMAIN_AGENT.equals(domain)) return "AI 核心";
        return "系统";
    }

    public static String annotationLabelZh(String label) {
        if (LABEL_TRUE_OFFLINE.equals(label)) return "确系真下线";
        if (LABEL_SILENT_NO_REPLY.equals(label)) return "静默不说话";
        if (LABEL_FALSE_ALARM.equals(label)) return "虚惊/偶发波动";
        if (LABEL_MANUAL_OP.equals(label)) return "人工操作";
        if (LABEL_DELIVERY_OBSERVED.equals(label)) return "确认已收到";
        if (LABEL_DELIVERY_NOT_SEEN.equals(label)) return "未见送达";
        return "";
    }

    public static String attributionLabelZh(String attr) {
        if (ATTR_EXTERNAL.equals(attr)) return "外部平台/网络";
        if (ATTR_INTERNAL.equals(attr)) return "自家程序/保活";
        if (ATTR_MANUAL.equals(attr)) return "人工操作";
        return "未知";
    }

    public static String severityLabelZh(String sev) {
        if (SEV_FATAL.equals(sev)) return "致命";
        if (SEV_WARN.equals(sev)) return "警告";
        if (SEV_OBSERVE.equals(sev)) return "测试观测";
        return "提示";
    }

    // ================================================================ 2. 数据结构

    public static final class RawEvent {
        public long tsWall;
        public long observedAt;
        public long tsMono;
        public long seq;
        public String id = "";
        public String bootId = "";
        public String relatedBootId = "";
        public String src = "unknown";
        public String source = "unknown";
        public String loginSegmentId = "";
        public String incidentId = "";
        public String operationId = "";
        public String obsId = "";
        public String sourceCode = "";
        public String botId = "";
        public String platform = "";
        public String deviceId = "";
        public String legacyCode = "";
        public boolean legacySummary;
        public String domain = "";
        public String kind = "";
        public String code = "";
        public String fp = "";
        public String evidence = "unknown";
        public String evidenceRef = "";
        public String unknown = "";
        public String reasonClass = "";
        public String decision = "";
        public String ruleId = "";
        public String ruleActual = "";
        long lastInboundAt, lastOutboundOkAt;
        boolean ticketPending;
        boolean closing;
        // [layer: shell-android] Keep only bounded observations; never retain the complete snapshot.
        String previousSegment = "", previousIncident = "", point = "", quickFlag = "", quickStage = "";
        long previousEnd, nativeMs = -1, silentMs = -1, silenceLimit = -1;
        int consecutive = -1;
        boolean noReceipt, readIssue;
        public long threshold;
        public long actualNum;
        public String phase = "";
        public String msfStatus = "";
        public String detail = "";
        public boolean experimental;
        // 测试伴随观测字段
        public String obsErrCode = "";
        public int delta10003 = -1;
        public int deltaIn = -1;
        public int deltaOutOk = -1;
        public boolean suspectedSilentOffline;
        public long onlineMsSnap;
    }

    public static final class Annotation {
        public String incidentKey = "";
        public String code = "";
        public String label = "";
        public String note = "";
        public long at;
        public String by = "local";
    }

    public static final class Incident {
        public String incidentKey = "";
        public String src = "unknown";
        public String source = "unknown";
        public String sourceCode = "";
        public String incidentId = "";
        public String loginSegmentId = "";
        public String bootId = "";
        public String code = "";
        public String rawCodeKey = ""; // 错误码维度键（如 MSF_SSO_ERR:-10004 或 AGENT_LLM_FAIL）
        public String titleZh = "";
        public String domain = "";
        public String severity = "";
        public String attribution = "";
        public boolean experimental;
        public boolean isOffline;
        public boolean isError;
        public long firstAt;
        public long lastAt;
        public int count;
        public String evidence = "";
        public String evidenceRef = "";
        public String unknown = "";
        public String adviceZh = "";
        public String summaryDetail = "";
        public String followupSummary = "";
        public boolean suspectedSilentOffline;
        public Annotation annotation;
        public final List<Annotation> annotations = new ArrayList<Annotation>();
        public final List<RawEvent> rawEvents = new ArrayList<RawEvent>();
    }

    public static final class OnlineSegment {
        public String loginSegmentId = "";
        public String bootId = "";
        public String status = "unknown";
        public String startCode = "";
        public long lastObservedAt;
        public long protocolReadyAt;
        public long businessReadyAt;
        public long businessEndAt;
        public int sampleCount;
        public int sampleGaps;
        public long firstTicketErrorAt, lastInboundAt, lastOutboundOkAt;
        public int ticketPendingSamples;
        public int terminalWindowErrors;
        public String endSource = "";
        public int errors03 = -1, errors04 = -1, missingReceipts = -1, consecutive = -1;
        public long heldMs = -1, holdLimit = -1, silentMs = -1, silenceLimit = -1;
        public long quickAt, nativeMs = -1;
        public String quickStage = "", quickCode = "";
        public final String[] points = {"", "", "", "", "", ""};
        private String endIncident = "", lastOperation = "";
        private long previousSampleAt;
        private long previousSampleMono;
        public long startAt;
        public long endAt; // 0 = 没有证据给出结束时刻
        public boolean active;
        public long mainDurationMs;
        public String endReason = "";
        // Q14 双口径字段
        public boolean hasSuspectedOffline;
        public long suspectedAt;
        public long effectiveDurationMs;
        public String suspectedLabel = "";
    }

    public static final class CodeStat {
        public String codeKey = "";
        public String code = "";
        public String titleZh = "";
        public String domain = "";
        public boolean experimental;
        public int totalHits;
        public int incidentCount;
        public long lastAt;
        public int followupChecked;
        public int followupSuspectedOffline;
        public int markedTrueOffline;
        public int markedSilent;
        public int markedFalseAlarm;
        public int markedManual;
    }

    public static final class Summary {
        public int totalEvents;
        public int unreadableRecords;
        public boolean partial;
        public int todayOffline;
        public int todayErrors;
        public int todayFatal;
        public int todayObserved;
        public int weekOffline;
        public int weekErrors;
        public int totalOffline;
        public int totalErrors;
        public int totalIncidents;
        public int totalSuspectedOffline;
        public int totalAnnotated;
        public long currentOnlineMs;
        public long medianOnlineMs;
        public long maxOnlineMs;
        public int silenceNoneCount;
        public int silentNoReplyCount;
        public int inboundStallCount;
        public int quietIdleCount;
        public final Map<String, Integer> byDomain = new LinkedHashMap<String, Integer>();
        public final Map<String, Integer> byAttribution = new LinkedHashMap<String, Integer>();
        public int trafficFileCount;
        public long trafficTotalBytes;
        public int sourceFileCount;
    }

    public static final class Report {
        public long generatedAt;
        public int rangeDays;
        public final Summary summary = new Summary();
        public final List<Annotation> unmatchedAnnotations = new ArrayList<Annotation>();
        public final List<Incident> incidents = new ArrayList<Incident>(); // 最新在前
        public final List<OnlineSegment> segments = new ArrayList<OnlineSegment>(); // 最新在前
        public final List<CodeStat> codeStats = new ArrayList<CodeStat>(); // 按出现次数降序
        public final List<RawEvent> allEvents = new ArrayList<RawEvent>(); // 时间升序，供 5m 上下文下钻
    }

    // ================================================================ 3. 文件加载与双轨解析

    /** 从 healthDir 加载最近 rangeDays 天（<=0 表示全部历史）的高价值事故与人工标注。 */
    public static Report loadFromDir(File healthDir, int rangeDays, long nowMs) {
        Report r = newReport(rangeDays, nowMs);
        List<Annotation> annotations = new ArrayList<Annotation>();
        Set<String> monitorIds = new HashSet<String>();
        int trafficCount = 0;
        long trafficBytes = 0L;
        int sourceFiles = 0;

        if (healthDir != null && healthDir.isDirectory()) {
            File[] files = healthDir.listFiles();
            if (files != null) {
                Arrays.sort(files, new Comparator<File>() {
                    @Override public int compare(File a, File b) {
                        return a.getName().compareTo(b.getName());
                    }
                });
                // 文件可能按 UTC 或设备本地日分卷；实际范围按每条记录的时间判断。
                String minDay = rangeDays > 0 ? dayKeyOf(nowMs - (rangeDays + 1L) * DAY_MS) : "";
                for (int i = 0; i < files.length; i++) {
                    File f = files[i];
                    if (f == null || !f.isFile()) continue;
                    String name = f.getName();
                    if (name.startsWith("traffic-") && name.endsWith(".jsonl")) {
                        trafficCount++;
                        trafficBytes += f.length();
                        continue;
                    }
                    if ("annotations.jsonl".equals(name)) {
                        readArchiveFile(f, r, annotations, null);
                        continue;
                    }
                    boolean monitor = name.matches("monitor-[0-9]{8}\\.jsonl");
                    boolean isHighValue = (monitor || name.startsWith("events-")
                            || name.startsWith("android-events-")
                            || name.startsWith("agent-events-")) && name.endsWith(".jsonl");
                    if (!isHighValue) continue;
                    if (!minDay.isEmpty()) {
                        String dk = extractDayKey(name);
                        if (!dk.isEmpty() && dk.compareTo(minDay) < 0) continue;
                    }
                    sourceFiles++;
                    readArchiveFile(f, r, null, monitor ? monitorIds : null);
                }
            } else r.summary.partial = true;
        } else r.summary.partial = true;
        // 旧版可能只有兼容摘要，尚未创建 health 目录。
        if (healthDir != null && "health".equals(healthDir.getName())) {
            File cache = new File(healthDir.getParentFile(), "monitor-events.jsonl");
            if (cache.isFile()) {
                sourceFiles++;
                readArchiveFile(cache, r, null, monitorIds);
            }
        }
        finishReport(r, annotations);
        r.summary.trafficFileCount = trafficCount;
        r.summary.trafficTotalBytes = trafficBytes;
        r.summary.sourceFileCount = sourceFiles;
        return r;
    }

    /** 仅手动清理高频流量轨（traffic-*.jsonl），绝不删除任何高价值事故轨或标注文件（Q13）。 */
    public static int clearTrafficFiles(File healthDir) {
        if (healthDir == null || !healthDir.isDirectory()) return 0;
        File[] files = healthDir.listFiles();
        if (files == null) return 0;
        int removed = 0;
        for (int i = 0; i < files.length; i++) {
            File f = files[i];
            if (f != null && f.isFile() && f.getName().startsWith("traffic-") && f.getName().endsWith(".jsonl")) {
                if (f.delete()) removed++;
            }
        }
        return removed;
    }

    /** 追加一条人工标注至 annotations.jsonl（本机与远程 P2P 共用，Q16）。 */
    public static boolean appendAnnotation(File healthDir, String incidentKey, String code,
                                           String label, String note, String by, long nowMs) {
        if (healthDir == null || nz(incidentKey).isEmpty() || nz(label).isEmpty()) return false;
        try {
            if (!healthDir.isDirectory() && !healthDir.mkdirs()) return false;
            Map<String, Object> m = new LinkedHashMap<String, Object>();
            m.put("incidentKey", incidentKey);
            m.put("code", nz(code));
            m.put("label", label);
            m.put("note", cut(nz(note).replace('\n', ' ').replace('\r', ' '), 160));
            m.put("at", nowMs > 0 ? nowMs : System.currentTimeMillis());
            m.put("by", nz(by).isEmpty() ? "local" : by);
            String line = BotConfigJson.write(m).replace("\n", "") + "\n";
            File out = new File(healthDir, "annotations.jsonl");
            synchronized (HealthArchiveEngine.class) {
                FileOutputStream fos = new FileOutputStream(out, true);
                try {
                    fos.write(line.getBytes(StandardCharsets.UTF_8));
                    fos.flush();
                } finally {
                    try { fos.close(); } catch (Throwable ignored) { }
                }
                try { out.setReadable(true, false); } catch (Throwable ignored) { }
            }
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    // ================================================================ 4. 纯内存核心聚合引擎

    public static Report parseRecords(List<String> eventLines, List<String> annotationLines, int rangeDays, long nowMs) {
        Report report = newReport(rangeDays, nowMs);
        List<Annotation> annotations = new ArrayList<Annotation>();
        if (annotationLines != null) for (String line : annotationLines) addRecord(line, report, annotations, null);
        if (eventLines != null) for (String line : eventLines) addRecord(line, report, null, null);
        finishReport(report, annotations);
        return report;
    }

    private static Report newReport(int rangeDays, long nowMs) {
        Report report = new Report();
        report.generatedAt = nowMs;
        report.rangeDays = rangeDays;
        initBuckets(report.summary);

        return report;
    }

    private static void finishReport(Report report, List<Annotation> annotations) {
        Collections.sort(report.allEvents, new Comparator<RawEvent>() {
            @Override public int compare(RawEvent a, RawEvent b) {
                if (a.tsWall != b.tsWall) return a.tsWall < b.tsWall ? -1 : 1;
                if (a.seq != b.seq) return a.seq < b.seq ? -1 : 1;
                return 0;
            }
        });

        List<OnlineSegment> ascSegments = buildOnlineSegments(report.allEvents);
        List<Incident> ascIncidents = aggregateIncidents(report, annotations);
        List<CodeStat> stats = buildCodeStats(ascIncidents);
        computeSummary(report.summary, report.allEvents, ascIncidents, ascSegments, report.generatedAt);

        // 最新在前输出
        for (int i = ascIncidents.size() - 1; i >= 0; i--) report.incidents.add(ascIncidents.get(i));
        for (int i = ascSegments.size() - 1; i >= 0; i--) report.segments.add(ascSegments.get(i));
        report.codeStats.addAll(stats);
    }

    private static boolean isBoundary(String code) {
        return "LOGIN_OK".equals(code) || "LOGIN_OBSERVATION_END".equals(code)
                || "LOGIN_SAMPLE".equals(code) || "ONEBOT_READY".equals(code)
                || "ONLINE_SEGMENT_START".equals(code) || "ONLINE_SEGMENT_END".equals(code)
                || "BOOT".equals(code) || "SILENCE_NONE".equals(code) || "QUIET_IDLE".equals(code);
    }

    private static boolean terminal(String code) {
        return "KICKED_OFFLINE".equals(code) || "TOKEN_EXPIRED".equals(code);
    }

    // 长度前缀避免字段中的分隔符造成不同元组同键；不把实例或人员标识写进标注键。
    private static String tuple(String... parts) {
        StringBuilder key = new StringBuilder();
        for (String p : parts) key.append(p.length()).append(':').append(p);
        return key.toString();
    }

    private static String directLink(RawEvent e) {
        if (e.bootId.isEmpty() || "unknown".equals(e.src)) return "";
        if (!e.incidentId.isEmpty()) return tuple("incident", e.loginSegmentId, e.incidentId);
        if (!e.obsId.isEmpty() && ("SSO_ANOMALY_OBSERVED".equals(e.code) || "SSO_ANOMALY_FOLLOWUP".equals(e.code)))
            return tuple("obs", e.bootId, e.src, e.loginSegmentId, e.obsId);
        if (!e.loginSegmentId.isEmpty() && !e.operationId.isEmpty())
            return tuple("operation", e.loginSegmentId, e.operationId);
        return "";
    }

    private static boolean conflict(String a, String b) {
        return !a.isEmpty() && !b.isEmpty() && !a.equals(b);
    }

    // 进程代次只在同一个来源内有意义。跨进程须同登录段、同直接引用。
    private static final class Group {
        final Incident incident = new Incident();
        final Map<String, String> boots = new HashMap<String, String>();
        String bot = "", platform = "", device = "", containerBoot = "";

        boolean accepts(RawEvent e) {
            if (conflict(bot, e.botId) || conflict(platform, e.platform) || conflict(device, e.deviceId)) return false;
            if (conflict(containerBoot, e.relatedBootId) || (containerTrack(e) && conflict(containerBoot, e.bootId))) return false;
            String boot = boots.get(e.src);
            return boot != null ? boot.equals(e.bootId) : !e.loginSegmentId.isEmpty();
        }

        void add(RawEvent e) {
            boots.put(e.src, e.bootId);
            if (containerTrack(e)) containerBoot = e.bootId;
            else if (!e.relatedBootId.isEmpty()) containerBoot = e.relatedBootId;
            if (!e.botId.isEmpty()) bot = e.botId;
            if (!e.platform.isEmpty()) platform = e.platform;
            if (!e.deviceId.isEmpty()) device = e.deviceId;
            Incident i = incident;
            Meta meta = eventMeta(e);
            if (i.count == 0) i.firstAt = e.tsWall;
            // 同事故不同阶段：优先显示明确终态，不把本地收尾动作写成前一事件的原因。
            if (i.count == 0 || (terminal(e.code) && !terminal(i.code)) || (confirmedOffline(e) && !i.isOffline)) {
                i.src = e.src;
                i.source = e.source;
                i.bootId = e.bootId;
                i.sourceCode = e.sourceCode;
                i.loginSegmentId = e.loginSegmentId;
                i.incidentId = e.incidentId;
                i.code = e.code;
                i.rawCodeKey = rawCodeKeyOf(e);
                i.titleZh = "observed".equals(e.evidence) ? meta.titleZh : "记录待核对 · " + e.code;
                i.domain = e.domain.isEmpty() ? meta.domain : e.domain;
                i.severity = meta.severity;
                i.attribution = "observed".equals(e.evidence) && !"unknown".equals(e.src) ? meta.attribution : ATTR_UNKNOWN;
                i.evidence = e.evidence;
                i.evidenceRef = e.evidenceRef;
                i.unknown = e.legacySummary ? "旧记录缺少可核对的来源或证据" : e.unknown;
                i.adviceZh = meta.adviceZh;
                i.summaryDetail = "来源：" + ("unknown".equals(e.source) ? "未知" : e.source)
                        + ("unknown".equals(e.src) || e.src.equals(e.source) ? "" : " · 记录端：" + e.src)
                        + (e.sourceCode.isEmpty() ? "" : " · 来源码：" + e.sourceCode);
            }
            if ("SSO_ANOMALY_FOLLOWUP".equals(e.code)) {
                i.followupSummary = "5 分钟伴随记录"
                        + (e.deltaIn >= 0 ? " · 入站 +" + e.deltaIn : "")
                        + (e.deltaOutOk >= 0 ? " · 出站成功记录 +" + e.deltaOutOk : "")
                        + (e.delta10003 >= 0 ? " · -10003 计数 +" + e.delta10003 : "");
            }
            i.isOffline |= confirmedOffline(e);
            i.isError |= meta.isErrorEvent;
            i.experimental |= e.experimental || meta.experimental;
            i.lastAt = e.tsWall;
            i.count++;
            i.rawEvents.add(e);
        }
    }

    private static boolean containerTrack(RawEvent e) {
        return "container".equals(e.src) || "native.lifecycle".equals(e.src) || "local.forensics".equals(e.src);
    }

    private static Meta eventMeta(RawEvent e) {
        if (e.readIssue && ("MEDIA_READ_RESULT".equals(e.code) || "FORWARD_READ_RESULT".equals(e.code)))
            return review("MEDIA_READ_RESULT".equals(e.code)?"图片或视频读取未完成":"合并转发未读到完整内容",DOMAIN_QQ_CHAT,"对照读取阶段、原生返回及主机文件状态，不要根据链接推断下载成功。");
        if ("OUTBOUND_RESULT".equals(e.code) && e.noReceipt)
            return review("已提交，未获回执",DOMAIN_QQ_CHAT,"核对对端是否收到，不要按失败自动补发。");
        if ("KICKED_OFFLINE".equals(e.code) && "native.lifecycle".equals(e.source) && "observed".equals(e.evidence))
            return new Meta("收到 QQ 原生下线通知", DOMAIN_QQ_AUTH, SEV_FATAL, ATTR_UNKNOWN,
                    false, true, true, "以通知时间为准，具体原因见原文；不计作本地保护停止。");
        if ("MSF_SSO_ERR".equals(e.code) && e.closing)
            return new Meta("终止时或之后的 MSF 回调", DOMAIN_QQ_AUTH, SEV_INFO, ATTR_UNKNOWN,
                    true, false, false, "保留原始记录，不计作本次下线先兆。");
        if ("TOKEN_EXPIRED".equals(e.code) && "local.ticket_rule".equals(e.source) && "observed".equals(e.evidence))
            return new Meta("连续会话错误 · 本地保护停止", DOMAIN_QQ_AUTH, SEV_FATAL, ATTR_UNKNOWN,
                    false, true, true, "本地停止不证明平台撤销了登录凭据。请单独核对后续手动登录结果。");
        return metaOf(e.code, "", e.src);
    }

    private static boolean confirmedOffline(RawEvent e) {
        return terminal(e.code) && "observed".equals(e.evidence) && "container".equals(e.src)
                && !e.bootId.isEmpty() && !e.loginSegmentId.isEmpty();
    }

    private static List<Incident> aggregateIncidents(Report report, List<Annotation> annotations) {
        List<Incident> out = new ArrayList<Incident>();
        Map<String, List<Group>> linked = new HashMap<String, List<Group>>();
        Map<String, Group> directRefs = new HashMap<String, Group>();
        Set<String> ids = new HashSet<String>();
        Set<String> ambiguousIds = new HashSet<String>();
        for (RawEvent e : report.allEvents) if (!e.id.isEmpty() && !ids.add(e.id)) ambiguousIds.add(e.id);
        Map<String, Incident> keys = new HashMap<String, Incident>();
        Map<String, Integer> occurrences = new HashMap<String, Integer>();
        for (RawEvent e : report.allEvents) {
            if (isBoundary(e.code)) continue;
            String link = directLink(e);
            List<Group> candidates = link.isEmpty() ? null : linked.get(link);
            Group selected = null;
            // evidenceRef 也可能是文件和行号；只接受唯一、完整匹配的已有事件 ID。
            if (link.isEmpty() && !e.evidenceRef.isEmpty() && !e.bootId.isEmpty() && !"unknown".equals(e.src)) {
                Group target = directRefs.get(e.evidenceRef);
                if (target != null && target.incident.loginSegmentId.equals(e.loginSegmentId) && target.accepts(e)) selected = target;
            }
            if (candidates != null) for (Group g : candidates) {
                if (!g.accepts(e)) continue;
                if (selected != null) { selected = null; break; } // 引用歧义，保持独立
                selected = g;
            }
            if (selected == null) {
                selected = new Group();
                if (!link.isEmpty()) {
                    if (candidates == null) linked.put(link, candidates = new ArrayList<Group>());
                    candidates.add(selected);
                }
                String identity = link.isEmpty() ? tuple(e.id, e.code, String.valueOf(e.tsWall), String.valueOf(e.seq), e.loginSegmentId) : link;
                String seed = tuple(e.deviceId, e.platform, e.botId, e.src, e.bootId, identity);
                String key = "v2:" + UUID.nameUUIDFromBytes(seed.getBytes(StandardCharsets.UTF_8));
                incMap(occurrences, key);
                if (occurrences.get(key) > 1) key += ":" + occurrences.get(key);
                selected.incident.incidentKey = key;
                keys.put(key, selected.incident);
                out.add(selected.incident);
            }
            selected.add(e);
            if (!e.id.isEmpty() && !ambiguousIds.contains(e.id) && !e.bootId.isEmpty() && !"unknown".equals(e.src))
                directRefs.put(e.id, selected);
            // 旧分钟键只用来读历史标注，绝不作为归并依据；撞键时人证单列。
            String oldKey = rawCodeKeyOf(e) + "@" + (e.tsWall / 60_000L);
            if (!keys.containsKey(oldKey)) keys.put(oldKey, selected.incident);
            else if (keys.get(oldKey) != selected.incident) keys.put(oldKey, null);
        }
        for (Annotation a : annotations) {
            Incident i = keys.get(a.incidentKey);
            if (i == null) report.unmatchedAnnotations.add(a);
            else attach(i, a);
        }
        Collections.sort(out, new Comparator<Incident>() {
            @Override public int compare(Incident a, Incident b) { return Long.compare(a.lastAt, b.lastAt); }
        });
        return out;
    }

    private static void attach(Incident i, Annotation a) {
        i.annotations.add(a);
        if (i.annotation == null || i.annotation.at <= a.at) i.annotation = a;
    }

    private static List<OnlineSegment> buildOnlineSegments(List<RawEvent> ascEvents) {
        List<OnlineSegment> segs = new ArrayList<OnlineSegment>();
        Map<String, OnlineSegment> current = new HashMap<String, OnlineSegment>();
        Map<String, OnlineSegment> legacy = new HashMap<String, OnlineSegment>();
        // Old writers flushed the terminal row after shutdown. Use its occurrence time,
        // never a nearby event or another login's timestamp. Raw record order stays intact.
        Map<String, OnlineSegment> bySegment = new HashMap<String, OnlineSegment>();
        Map<String, OnlineSegment> endings = new HashMap<>();
        Set<String> ambiguous = new HashSet<>();
        for (RawEvent e : ascEvents) {
            String instance = tuple(e.deviceId, e.botId, e.platform);
            boolean start = "LOGIN_OK".equals(e.code);
            boolean ready = "ONLINE_SEGMENT_START".equals(e.code);
            boolean end = "ONLINE_SEGMENT_END".equals(e.code);
            boolean observed = "container".equals(e.src) && "observed".equals(e.evidence)
                    && !e.bootId.isEmpty() && e.tsWall > 0;
            if (start || (ready && e.loginSegmentId.isEmpty())) {
                OnlineSegment s = new OnlineSegment();
                s.startCode = e.code;
                s.bootId = e.bootId;
                s.loginSegmentId = e.loginSegmentId;
                s.startAt = s.lastObservedAt = e.tsWall;
                segs.add(s);
                if (ready) {
                    s.businessReadyAt = e.tsWall;
                    s.endReason = "仅有业务段记录，原生登录时间未知";
                    if (observed) legacy.put(tuple(instance, e.bootId), s);
                } else if (observed && !e.loginSegmentId.isEmpty()) {
                    s.errors03 = s.errors04 = s.missingReceipts = 0;
                    bySegment.put(tuple(instance, e.bootId, e.loginSegmentId), s);
                    OnlineSegment prior = current.put(instance, s);
                    if (prior != null) {
                        prior.active = false;
                        prior.status = "unknown";
                        prior.endReason = "已出现新的登录记录，前段结束时间未知";
                    }
                    s.active = true;
                    s.status = "pending";
                    s.previousSampleAt = e.tsWall;
                    s.previousSampleMono = e.tsMono;
                } else s.endReason = "缺少登录段、代次、来源或实测时间";
                continue;
            }
            if (!observed) continue;
            if (end && e.loginSegmentId.isEmpty()) {
                OnlineSegment s = legacy.remove(tuple(instance, e.bootId));
                if (s != null) {
                    s.businessEndAt = s.lastObservedAt = e.tsWall;
                    s.mainDurationMs = e.tsWall - s.startAt;
                }
                continue;
            }
            OnlineSegment s = current.get(instance);
            if (s == null || !e.bootId.equals(s.bootId) || !e.loginSegmentId.equals(s.loginSegmentId)) continue;
            if ("ONEBOT_READY".equals(e.code) && s.protocolReadyAt == 0) s.protocolReadyAt = e.tsWall;
            if (ready && s.businessReadyAt == 0) s.businessReadyAt = e.tsWall;
            if (end) s.businessEndAt = e.tsWall;
            if ("LOGIN_SAMPLE".equals(e.code) || "SSO_TICKET_STORM_OFFLINE".equals(e.code)) {
                if (e.lastInboundAt >= s.startAt && e.lastInboundAt <= e.tsWall) s.lastInboundAt = Math.max(s.lastInboundAt, e.lastInboundAt);
                if (e.lastOutboundOkAt >= s.startAt && e.lastOutboundOkAt <= e.tsWall) s.lastOutboundOkAt = Math.max(s.lastOutboundOkAt, e.lastOutboundOkAt);
                if ("LOGIN_SAMPLE".equals(e.code) && e.ticketPending) s.ticketPendingSamples++;
            }
            if ("LOGIN_SAMPLE".equals(e.code) || terminal(e.code) || "LOGIN_OBSERVATION_END".equals(e.code)) {
                boolean sample = "LOGIN_SAMPLE".equals(e.code);
                long delta = (e.observedAt > 0 ? e.observedAt : e.tsWall) - s.previousSampleAt;
                long monoDelta = e.tsMono > 0 && s.previousSampleMono > 0 && (sample || e.observedAt == e.tsWall)
                        ? e.tsMono - s.previousSampleMono : delta;
                if (delta > 120_000L || delta < 0 || monoDelta > 120_000L || monoDelta < 0) s.sampleGaps++;
                if (sample) {
                    s.sampleCount++;
                    s.previousSampleAt = e.tsWall;
                    s.previousSampleMono = e.tsMono;
                }
            }
            if (terminal(e.code) || "LOGIN_OBSERVATION_END".equals(e.code)) {
                current.remove(instance);
                s.active = false;
                long at = e.observedAt > 0 ? e.observedAt : e.tsWall;
                if (at < s.startAt || at > e.tsWall) {
                    s.status = "unknown";
                    s.endReason = "终止时间与登录或记录时间冲突";
                    continue;
                }
                s.endAt = at;
                s.status = terminal(e.code) ? "closed" : "unknown";
                s.endReason = eventMeta(e).titleZh;
                if (terminal(e.code)) {
                    if ("native.lifecycle".equals(e.source) || ("TOKEN_EXPIRED".equals(e.code) && "local.ticket_rule".equals(e.source)))
                        s.endSource = e.source;
                    s.endIncident = e.incidentId;
                    if (!e.incidentId.isEmpty()) {
                        String ref = tuple(instance, s.loginSegmentId, e.incidentId, Long.toString(at));
                        if (endings.put(ref, s) != null) ambiguous.add(ref);
                    }
                }
            }
            // 不把最后记录到当前时间之间的缺测自动计为在线。
            s.lastObservedAt = s.active ? e.tsWall : s.endAt;
            s.mainDurationMs = s.lastObservedAt - s.startAt;
        }
        for (RawEvent e : ascEvents) {
            if (!"container".equals(e.src) || e.bootId.isEmpty() || e.legacySummary) continue;
            boolean measured = "observed".equals(e.evidence);
            String instance = tuple(e.deviceId, e.botId, e.platform);
            // A manual attempt normally has a new boot and no active segment. Never join by proximity.
            if (!e.previousSegment.isEmpty() && !e.previousIncident.isEmpty() && !e.operationId.isEmpty()
                    && e.previousEnd > 0 && e.tsWall >= e.previousEnd && e.tsWall - e.previousEnd <= DAY_MS
                    && ("QUICK_LOGIN_STAGE".equals(e.code) || "QUICK_LOGIN_FAILED".equals(e.code)
                        || "QUICK_LOGIN_OBSERVATION".equals(e.code))) {
                String ref = tuple(instance, e.previousSegment, e.previousIncident, Long.toString(e.previousEnd));
                OnlineSegment prev = endings.get(ref);
                if (prev == null || ambiguous.contains(ref)) continue;
                String op = tuple(e.bootId,e.operationId);
                if (!op.equals(prev.lastOperation)) {
                    if (!measured || !("local.lifecycle".equals(e.source) || "native.quick_login".equals(e.source)
                            || "native.login_list".equals(e.source))) continue;
                    prev.lastOperation = op;
                    prev.quickAt = 0;
                    prev.points[4] = prev.points[5] = prev.quickCode = prev.quickStage = "";
                    prev.nativeMs = -1;
                }
                if ("QUICK_LOGIN_OBSERVATION".equals(e.code)) {
                    recordPoint(prev,e,4,5);
                } else if (measured && ("native.quick_login".equals(e.source) || "local.lifecycle".equals(e.source))) {
                    prev.quickAt = e.tsWall;
                    prev.quickStage = e.quickStage;
                    prev.quickCode = "native.quick_login".equals(e.source) && e.sourceCode.matches("-?[0-9]{1,9}") ? e.sourceCode : "";
                    prev.nativeMs = e.nativeMs;
                }
                continue;
            }
            OnlineSegment s = bySegment.get(tuple(instance, e.bootId, e.loginSegmentId));
            if (s == null || e.tsWall < s.startAt) continue;
            if ("QUICK_LOGIN_OBSERVATION".equals(e.code) && (s.endAt == 0 || e.tsWall <= s.endAt
                    || (!s.endIncident.isEmpty() && s.endIncident.equals(e.incidentId)))) recordPoint(s,e,0,3);
            if (!measured) continue;
            if ("SSO_TICKET_STORM_OFFLINE".equals(e.code) && "local.ticket_rule".equals(e.source)
                    && !s.endIncident.isEmpty() && s.endIncident.equals(e.incidentId) && e.source.equals(s.endSource)) {
                s.consecutive = e.consecutive;
                s.heldMs = e.ruleActual.isEmpty() ? -1 : e.actualNum;
                s.holdLimit = e.threshold > 0 ? e.threshold : -1;
                s.silentMs = e.silentMs;
                s.silenceLimit = e.silenceLimit;
            }
            if (e.noReceipt && "OUTBOUND_RESULT".equals(e.code) && "local.protocol".equals(e.source)
                    && (s.endAt == 0 || e.tsWall < s.endAt)) s.missingReceipts++;
            if (!"MSF_SSO_ERR".equals(e.code) || !"native.msf".equals(e.source)) continue;
            e.closing |= s.endAt > 0 && e.tsWall >= s.endAt;
            String number = e.sourceCode.isEmpty() ? e.ruleActual : e.sourceCode;
            if (!"-10003".equals(number) && !"-10004".equals(number)) continue;
            if (e.closing) s.terminalWindowErrors++;
            else {
                // [layer: shell-android] 先用原生观察时刻排除清理回调，再补齐两次采样间的收发时钟。
                if (e.lastInboundAt >= s.startAt && e.lastInboundAt <= e.tsWall) s.lastInboundAt = Math.max(s.lastInboundAt, e.lastInboundAt);
                if (e.lastOutboundOkAt >= s.startAt && e.lastOutboundOkAt <= e.tsWall) s.lastOutboundOkAt = Math.max(s.lastOutboundOkAt, e.lastOutboundOkAt);
                if (s.firstTicketErrorAt == 0) s.firstTicketErrorAt = e.tsWall;
                if ("-10003".equals(number)) s.errors03++; else s.errors04++;
            }
        }
        return segs;
    }

    private static void recordPoint(OnlineSegment s, RawEvent e, int from, int to) {
        if (!e.point.matches("T[0-5]")) return;
        int i = e.point.charAt(1) - '0';
        if (i < from || i > to) return;
        s.points[i] = "native.login_list".equals(e.source) && "observed".equals(e.evidence)
                ? e.quickFlag.isEmpty() ? "unknown" : e.quickFlag : "unread";
    }

    private static String flag(Object v) {
        String value = strOf(v);
        return value.matches("enabled|disabled|absent|non_boolean|mixed|unread|unknown") ? value : "";
    }

    private static String stage(Object v) {
        String value = strOf(v);
        return value.matches("submitted|waiting_channel|reading_list|rejected|not_submitted|accepted|authenticated|verification|channel_timeout|exception|unconfirmed|cancelled|identity_rejected") ? value : "";
    }

    private static int metric(Map<String,Object> m,String k) {
        return m.get(k) instanceof BotConfigJson.Num ? countOf(m.get(k)) : -1;
    }

    private static List<CodeStat> buildCodeStats(List<Incident> ascIncidents) {
        Map<String, CodeStat> map = new LinkedHashMap<String, CodeStat>();
        for (Incident inc : ascIncidents) {
            Set<String> counted = new HashSet<String>();
            for (RawEvent e : inc.rawEvents) {
                String key = rawCodeKeyOf(e);
                CodeStat cs = map.get(key);
                if (cs == null) {
                    Meta meta = eventMeta(e);
                    cs = new CodeStat();
                    cs.codeKey = key;
                    cs.code = e.code;
                    cs.titleZh = meta.titleZh;
                    cs.domain = e.domain.isEmpty() ? meta.domain : e.domain;
                    cs.experimental = e.experimental || meta.experimental;
                    map.put(key, cs);
                }
                if (counted.add(key)) cs.incidentCount++;
                cs.totalHits++;
                cs.lastAt = Math.max(cs.lastAt, e.tsWall);
            }
            CodeStat cs = map.get(inc.rawCodeKey);
            if (!inc.followupSummary.isEmpty()) cs.followupChecked++;
            for (Annotation a : inc.annotations) {
                if (LABEL_TRUE_OFFLINE.equals(a.label)) cs.markedTrueOffline++;
                else if (LABEL_SILENT_NO_REPLY.equals(a.label)) cs.markedSilent++;
                else if (LABEL_FALSE_ALARM.equals(a.label)) cs.markedFalseAlarm++;
                else if (LABEL_MANUAL_OP.equals(a.label)) cs.markedManual++;
            }
        }
        List<CodeStat> list = new ArrayList<CodeStat>(map.values());
        Collections.sort(list, new Comparator<CodeStat>() {
            @Override public int compare(CodeStat a, CodeStat b) {
                if (a.totalHits != b.totalHits) return b.totalHits - a.totalHits;
                return a.lastAt > b.lastAt ? -1 : (a.lastAt < b.lastAt ? 1 : 0);
            }
        });
        return list;
    }

    private static void computeSummary(Summary sum, List<RawEvent> ascEvents,
                                       List<Incident> ascIncidents, List<OnlineSegment> ascSegments, long nowMs) {
        java.util.Calendar today = java.util.Calendar.getInstance();
        today.setTimeInMillis(nowMs);
        today.set(java.util.Calendar.HOUR_OF_DAY, 0);
        today.set(java.util.Calendar.MINUTE, 0);
        today.set(java.util.Calendar.SECOND, 0);
        today.set(java.util.Calendar.MILLISECOND, 0);
        long dayStart = today.getTimeInMillis();
        long weekStart = nowMs - 7L * DAY_MS;
        sum.totalEvents = ascEvents.size();

        for (int i = 0; i < ascEvents.size(); i++) {
            String c = ascEvents.get(i).code;
            if ("SILENCE_NONE".equals(c)) sum.silenceNoneCount++;
            else if ("SILENT_NO_REPLY".equals(c)) sum.silentNoReplyCount++;
            else if ("INBOUND_STALL_SUSPECT".equals(c)) sum.inboundStallCount++;
            else if ("QUIET_IDLE".equals(c)) sum.quietIdleCount++;
        }

        for (int i = 0; i < ascIncidents.size(); i++) {
            Incident inc = ascIncidents.get(i);
            sum.totalIncidents++;
            boolean offline = false;
            for (RawEvent e : inc.rawEvents) {
                boolean inToday = e.tsWall >= dayStart;
                boolean inWeek = e.tsWall >= weekStart;
                Meta meta = eventMeta(e);
                if (!offline && confirmedOffline(e)) {
                    sum.totalOffline++;
                    if (inToday) sum.todayOffline++;
                    if (inWeek) sum.weekOffline++;
                    offline = true;
                }
                if (meta.isErrorEvent) {
                    sum.totalErrors++;
                    if (inToday) sum.todayErrors++;
                    if (inWeek) sum.weekErrors++;
                }
                if (inToday && SEV_FATAL.equals(meta.severity)) sum.todayFatal++;
                if (inToday && (meta.experimental || e.experimental)) sum.todayObserved++;
            }
            if (inc.annotation != null) sum.totalAnnotated++;

            incMap(sum.byDomain, inc.domain);
            incMap(sum.byAttribution, inc.attribution);
        }

        List<Long> durations = new ArrayList<Long>();
        int pending = 0;
        for (int i = 0; i < ascSegments.size(); i++) {
            OnlineSegment seg = ascSegments.get(i);
            if (seg.active) {
                pending++;
                // 仅供“未闭合段跨度”展示；多个实例或缺测时不挑一个冒充当前值。
                sum.currentOnlineMs = pending == 1 && seg.sampleCount > 0 && seg.sampleGaps == 0
                        && nowMs - seg.previousSampleAt <= 120_000L ? seg.previousSampleAt - seg.startAt : 0;
            }
            if (!"closed".equals(seg.status)) continue;
            long eff = seg.mainDurationMs;
            if (eff > 0L) {
                durations.add(eff);
                if (eff > sum.maxOnlineMs) sum.maxOnlineMs = eff;
            }
        }
        if (!durations.isEmpty()) {
            Collections.sort(durations);
            long low = durations.get((durations.size() - 1) / 2);
            sum.medianOnlineMs = low + (durations.get(durations.size() / 2) - low) / 2;
        }
    }

    private static void initBuckets(Summary sum) {
        sum.byDomain.put(DOMAIN_QQ_AUTH, 0);
        sum.byDomain.put(DOMAIN_QQ_CHAT, 0);
        sum.byDomain.put(DOMAIN_PROCESS, 0);
        sum.byDomain.put(DOMAIN_PLATFORM, 0);
        sum.byDomain.put(DOMAIN_AGENT, 0);
        sum.byDomain.put(DOMAIN_SYSTEM, 0);

        sum.byAttribution.put(ATTR_EXTERNAL, 0);
        sum.byAttribution.put(ATTR_INTERNAL, 0);
        sum.byAttribution.put(ATTR_MANUAL, 0);
        sum.byAttribution.put(ATTR_UNKNOWN, 0);
    }

    private static void incMap(Map<String, Integer> map, String key) {
        Integer v = map.get(key);
        map.put(key, v == null ? 1 : v + 1);
    }

    // ================================================================ 5. 远程 P2P JSON 序列化（Q10）

    private static Map<String, Object> annotationJson(Annotation a) {
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        m.put("incidentKey", a.incidentKey);
        m.put("code", a.code);
        m.put("label", a.label);
        m.put("note", a.note);
        m.put("at", a.at);
        m.put("by", a.by);
        return m;
    }

    private static List<Object> annotationsJson(List<Annotation> annotations) {
        List<Object> data = new ArrayList<Object>();
        for (Annotation a : annotations) data.add(annotationJson(a));
        return data;
    }

    /** 将聚合报告序列化为紧凑 JSON（供远程 P2P health.archive RPC 传输，零 org.json 依赖）。 */
    public static String toCompactJson(Report r, int maxIncidents, int maxSegments, int maxCodeStats) {
        Map<String, Object> root = new LinkedHashMap<String, Object>();
        root.put("archiveVersion", 2);
        root.put("unmatchedAnnotations", annotationsJson(r.unmatchedAnnotations));
        root.put("generatedAt", r.generatedAt);
        root.put("rangeDays", r.rangeDays);

        Map<String, Object> s = new LinkedHashMap<String, Object>();
        s.put("totalEvents", r.summary.totalEvents);
        s.put("unreadableRecords", r.summary.unreadableRecords);
        s.put("partial", r.summary.partial || r.incidents.size() > maxIncidents || r.segments.size() > maxSegments
                || r.codeStats.size() > maxCodeStats);
        s.put("todayOffline", r.summary.todayOffline);
        s.put("todayErrors", r.summary.todayErrors);
        s.put("todayFatal", r.summary.todayFatal);
        s.put("todayObserved", r.summary.todayObserved);
        s.put("weekOffline", r.summary.weekOffline);
        s.put("weekErrors", r.summary.weekErrors);
        s.put("totalOffline", r.summary.totalOffline);
        s.put("totalErrors", r.summary.totalErrors);
        s.put("totalIncidents", r.summary.totalIncidents);
        s.put("totalSuspectedOffline", r.summary.totalSuspectedOffline);
        s.put("totalAnnotated", r.summary.totalAnnotated);
        s.put("currentOnlineMs", r.summary.currentOnlineMs);
        s.put("medianOnlineMs", r.summary.medianOnlineMs);
        s.put("maxOnlineMs", r.summary.maxOnlineMs);
        s.put("silenceNoneCount", r.summary.silenceNoneCount);
        s.put("silentNoReplyCount", r.summary.silentNoReplyCount);
        s.put("inboundStallCount", r.summary.inboundStallCount);
        s.put("quietIdleCount", r.summary.quietIdleCount);
        s.put("trafficFileCount", r.summary.trafficFileCount);
        s.put("trafficTotalBytes", r.summary.trafficTotalBytes);
        s.put("sourceFileCount", r.summary.sourceFileCount);
        s.put("byDomain", new LinkedHashMap<String, Object>(r.summary.byDomain));
        s.put("byAttribution", new LinkedHashMap<String, Object>(r.summary.byAttribution));
        root.put("summary", s);

        List<Object> incs = new ArrayList<Object>();
        int limI = Math.min(r.incidents.size(), Math.max(1, maxIncidents));
        for (int i = 0; i < limI; i++) {
            Incident it = r.incidents.get(i);
            Map<String, Object> m = new LinkedHashMap<String, Object>();
            m.put("incidentKey", it.incidentKey);
            m.put("src", it.src);
            m.put("source", it.source);
            m.put("sourceCode", it.sourceCode);
            m.put("bootId", it.bootId);
            m.put("incidentId", it.incidentId);
            m.put("loginSegmentId", it.loginSegmentId);
            m.put("code", it.code);
            m.put("rawCodeKey", it.rawCodeKey);
            m.put("titleZh", it.titleZh);
            m.put("domain", it.domain);
            m.put("severity", it.severity);
            m.put("attribution", it.attribution);
            m.put("experimental", it.experimental);
            m.put("isOffline", it.isOffline);
            m.put("isError", it.isError);
            m.put("firstAt", it.firstAt);
            m.put("lastAt", it.lastAt);
            m.put("count", it.count);
            m.put("evidence", it.evidence);
            m.put("evidenceRef", it.evidenceRef);
            m.put("unknown", it.unknown);
            m.put("adviceZh", it.adviceZh);
            m.put("summaryDetail", it.summaryDetail);
            m.put("followupSummary", it.followupSummary);
            m.put("suspectedSilentOffline", it.suspectedSilentOffline);
            if (it.annotation != null) m.put("annotation", annotationJson(it.annotation));
            m.put("annotations", annotationsJson(it.annotations));
            List<Object> sub = new ArrayList<Object>();
            int subMax = Math.min(it.rawEvents.size(), 10);
            if (subMax < it.count) s.put("partial", true);
            for (int k = 0; k < subMax; k++) {
                RawEvent re = it.rawEvents.get(k);
                Map<String, Object> rm = new LinkedHashMap<String, Object>();
                rm.put("tsWall", re.tsWall);
                rm.put("observedAt", re.observedAt);
                rm.put("tsMono", re.tsMono);
                rm.put("id", re.id);
                rm.put("seq", re.seq);
                rm.put("src", re.src);
                rm.put("source", re.source);
                rm.put("sourceCode", re.sourceCode);
                rm.put("bootId", re.bootId);
                rm.put("relatedBootId", re.relatedBootId);
                rm.put("incidentId", re.incidentId);
                rm.put("loginSegmentId", re.loginSegmentId);
                rm.put("operationId", re.operationId);
                rm.put("legacyCode", re.legacyCode);
                rm.put("legacySummary", re.legacySummary);
                rm.put("evidenceRef", re.evidenceRef);
                rm.put("code", re.code);
                rm.put("evidence", re.evidence);
                rm.put("phase", re.phase);
                rm.put("msfStatus", re.msfStatus);
                rm.put("detail", cut(re.detail, 140));
                if (re.detail.length() > 140) s.put("partial", true);
                sub.add(rm);
            }
            m.put("rawEvents", sub);
            incs.add(m);
        }
        root.put("incidents", incs);

        List<Object> segs = new ArrayList<Object>();
        int limS = Math.min(r.segments.size(), Math.max(1, maxSegments));
        for (int i = 0; i < limS; i++) {
            OnlineSegment sg = r.segments.get(i);
            Map<String, Object> m = new LinkedHashMap<String, Object>();
            m.put("startAt", sg.startAt);
            m.put("status", sg.status);
            m.put("loginSegmentId", sg.loginSegmentId);
            m.put("bootId", sg.bootId);
            m.put("startCode", sg.startCode);
            m.put("businessReadyAt", sg.businessReadyAt);
            m.put("protocolReadyAt", sg.protocolReadyAt);
            m.put("businessEndAt", sg.businessEndAt);
            m.put("sampleCount", sg.sampleCount);
            m.put("sampleGaps", sg.sampleGaps);
            m.put("firstTicketErrorAt", sg.firstTicketErrorAt);
            m.put("lastInboundAt", sg.lastInboundAt);
            m.put("lastOutboundOkAt", sg.lastOutboundOkAt);
            m.put("ticketPendingSamples", sg.ticketPendingSamples);
            m.put("terminalWindowErrors", sg.terminalWindowErrors);
            m.put("endSource", sg.endSource);
            m.put("errors03",sg.errors03); m.put("errors04",sg.errors04);
            m.put("missingReceipts",sg.missingReceipts); m.put("consecutive",sg.consecutive);
            m.put("heldMs",sg.heldMs); m.put("holdLimit",sg.holdLimit);
            m.put("silentMs",sg.silentMs); m.put("silenceLimit",sg.silenceLimit);
            m.put("quickAt",sg.quickAt); m.put("quickStage",sg.quickStage);
            m.put("quickCode",sg.quickCode); m.put("nativeMs",sg.nativeMs);
            m.put("points",Arrays.asList(sg.points));
            m.put("lastObservedAt", sg.lastObservedAt);
            m.put("endAt", sg.endAt);
            m.put("active", sg.active);
            m.put("mainDurationMs", sg.mainDurationMs);
            m.put("endReason", sg.endReason);
            m.put("hasSuspectedOffline", sg.hasSuspectedOffline);
            m.put("suspectedAt", sg.suspectedAt);
            m.put("effectiveDurationMs", sg.effectiveDurationMs);
            m.put("suspectedLabel", sg.suspectedLabel);
            segs.add(m);
        }
        root.put("segments", segs);

        List<Object> stats = new ArrayList<Object>();
        int limC = Math.min(r.codeStats.size(), Math.max(1, maxCodeStats));
        for (int i = 0; i < limC; i++) {
            CodeStat cs = r.codeStats.get(i);
            Map<String, Object> m = new LinkedHashMap<String, Object>();
            m.put("codeKey", cs.codeKey);
            m.put("code", cs.code);
            m.put("titleZh", cs.titleZh);
            m.put("domain", cs.domain);
            m.put("experimental", cs.experimental);
            m.put("totalHits", cs.totalHits);
            m.put("incidentCount", cs.incidentCount);
            m.put("lastAt", cs.lastAt);
            m.put("followupChecked", cs.followupChecked);
            m.put("followupSuspectedOffline", cs.followupSuspectedOffline);
            m.put("markedTrueOffline", cs.markedTrueOffline);
            m.put("markedSilent", cs.markedSilent);
            m.put("markedFalseAlarm", cs.markedFalseAlarm);
            m.put("markedManual", cs.markedManual);
            stats.add(m);
        }
        root.put("codeStats", stats);
        return BotConfigJson.write(root);
    }

    // 旧远端曾按时间折叠不同事件、补 observed、改写归因。仅用可见原事件重建，明确范围不全。
    private static Report readLegacyCompact(Map<String, Object> root, Report r) {
        r.summary.partial = true;
        List<Annotation> annotations = new ArrayList<Annotation>();
        List<Object> incidents = BotConfigJson.asArray(root.get("incidents"));
        if (incidents != null) for (Object item : incidents) {
            Map<String, Object> m = BotConfigJson.asObject(item);
            if (m == null) continue;
            Map<String, Object> ann = BotConfigJson.asObject(m.get("annotation"));
            if (ann != null) {
                Annotation a = annotationFrom(ann);
                a.incidentKey = strOf(m.get("incidentKey"));
                a.code = strOf(m.get("code"));
                annotations.add(a);
            }
            List<Object> rows = BotConfigJson.asArray(m.get("rawEvents"));
            if (rows == null || rows.isEmpty()) {
                RawEvent e = new RawEvent();
                e.code = "HISTORICAL_RECORD";
                e.legacyCode = strOf(m.get("code"));
                e.tsWall = longOf(m.get("firstAt"));
                e.detail = strOf(m.get("summaryDetail"));
                r.allEvents.add(e);
            } else for (Object row : rows) addRecord(BotConfigJson.write(row), r, null, null);
        }
        List<Object> segments = BotConfigJson.asArray(root.get("segments"));
        if (segments != null) for (Object seg : segments) {
            Map<String, Object> m = BotConfigJson.asObject(seg);
            if (m == null) continue;
            RawEvent e = new RawEvent();
            e.tsWall = longOf(m.get("startAt"));
            e.code = "ONLINE_SEGMENT_START";
            r.allEvents.add(e);
        }
        finishReport(r, annotations);
        return r;
    }

    /** 从远程 P2P RPC 返回的 JSON 还原 Report 对象。 */
    public static Report fromCompactJson(String json) {
        Report r = new Report();
        initBuckets(r.summary);
        r.summary.partial = true;
        if (json == null || json.trim().isEmpty()) return r;
        Object parsed;
        try {
            parsed = BotConfigJson.parse(json);
        } catch (Throwable ignored) {
            return r;
        }
        Map<String, Object> root = BotConfigJson.asObject(parsed);
        if (root == null) return r;
        r.generatedAt = longOf(root.get("generatedAt"));
        r.rangeDays = (int) longOf(root.get("rangeDays"));
        if (longOf(root.get("archiveVersion")) < 2) return readLegacyCompact(root, r);
        List<Object> unmatched = BotConfigJson.asArray(root.get("unmatchedAnnotations"));
        if (unmatched != null) for (Object entry : unmatched) {
            Map<String, Object> m = BotConfigJson.asObject(entry);
            if (m != null) r.unmatchedAnnotations.add(annotationFrom(m));
        }

        Map<String, Object> s = BotConfigJson.asObject(root.get("summary"));
        if (s != null) {
            r.summary.totalEvents = (int) longOf(s.get("totalEvents"));
            r.summary.unreadableRecords = (int) longOf(s.get("unreadableRecords"));
            r.summary.partial = boolOf(s.get("partial"));
            r.summary.todayOffline = (int) longOf(s.get("todayOffline"));
            r.summary.todayErrors = (int) longOf(s.get("todayErrors"));
            r.summary.todayFatal = (int) longOf(s.get("todayFatal"));
            r.summary.todayObserved = (int) longOf(s.get("todayObserved"));
            r.summary.weekOffline = (int) longOf(s.get("weekOffline"));
            r.summary.weekErrors = (int) longOf(s.get("weekErrors"));
            r.summary.totalOffline = (int) longOf(s.get("totalOffline"));
            r.summary.totalErrors = (int) longOf(s.get("totalErrors"));
            r.summary.totalIncidents = (int) longOf(s.get("totalIncidents"));
            r.summary.totalSuspectedOffline = (int) longOf(s.get("totalSuspectedOffline"));
            r.summary.totalAnnotated = (int) longOf(s.get("totalAnnotated"));
            r.summary.currentOnlineMs = longOf(s.get("currentOnlineMs"));
            r.summary.medianOnlineMs = longOf(s.get("medianOnlineMs"));
            r.summary.maxOnlineMs = longOf(s.get("maxOnlineMs"));
            r.summary.silenceNoneCount = (int) longOf(s.get("silenceNoneCount"));
            r.summary.silentNoReplyCount = (int) longOf(s.get("silentNoReplyCount"));
            r.summary.inboundStallCount = (int) longOf(s.get("inboundStallCount"));
            r.summary.quietIdleCount = (int) longOf(s.get("quietIdleCount"));
            r.summary.trafficFileCount = (int) longOf(s.get("trafficFileCount"));
            r.summary.trafficTotalBytes = longOf(s.get("trafficTotalBytes"));
            r.summary.sourceFileCount = (int) longOf(s.get("sourceFileCount"));
            readIntMap(BotConfigJson.asObject(s.get("byDomain")), r.summary.byDomain);
            readIntMap(BotConfigJson.asObject(s.get("byAttribution")), r.summary.byAttribution);
        }

        List<Object> incs = BotConfigJson.asArray(root.get("incidents"));
        if (incs != null) {
            for (int i = 0; i < incs.size(); i++) {
                Map<String, Object> m = BotConfigJson.asObject(incs.get(i));
                if (m == null) continue;
                Incident it = new Incident();
                it.incidentKey = strOf(m.get("incidentKey"));
                it.src = strOf(m.get("src"));
                it.source = strOf(m.get("source"));
                if (it.src.isEmpty()) it.src = "unknown";
                it.sourceCode = strOf(m.get("sourceCode"));
                it.bootId = strOf(m.get("bootId"));
                it.incidentId = strOf(m.get("incidentId"));
                it.loginSegmentId = strOf(m.get("loginSegmentId"));
                it.code = strOf(m.get("code"));
                it.rawCodeKey = strOf(m.get("rawCodeKey"));
                it.titleZh = strOf(m.get("titleZh"));
                it.domain = strOf(m.get("domain"));
                it.severity = strOf(m.get("severity"));
                it.attribution = strOf(m.get("attribution"));
                it.experimental = boolOf(m.get("experimental"));
                it.isOffline = boolOf(m.get("isOffline"));
                it.isError = boolOf(m.get("isError"));
                it.firstAt = longOf(m.get("firstAt"));
                it.lastAt = longOf(m.get("lastAt"));
                it.count = (int) longOf(m.get("count"));
                it.evidence = strOf(m.get("evidence"));
                if (it.evidence.isEmpty()) it.evidence = "unknown";
                it.evidenceRef = strOf(m.get("evidenceRef"));
                it.unknown = strOf(m.get("unknown"));
                it.adviceZh = strOf(m.get("adviceZh"));
                it.summaryDetail = strOf(m.get("summaryDetail"));
                it.followupSummary = strOf(m.get("followupSummary"));
                it.suspectedSilentOffline = boolOf(m.get("suspectedSilentOffline"));
                List<Object> notes = BotConfigJson.asArray(m.get("annotations"));
                if (notes != null) for (Object note : notes) {
                    Map<String, Object> am = BotConfigJson.asObject(note);
                    if (am != null) attach(it, annotationFrom(am));
                }
                List<Object> sub = BotConfigJson.asArray(m.get("rawEvents"));
                if (sub != null) {
                    for (int k = 0; k < sub.size(); k++) {
                        Map<String, Object> rm = BotConfigJson.asObject(sub.get(k));
                        if (rm == null) continue;
                        RawEvent re = eventFrom(rm);
                        if (re == null) continue;
                        re.phase = strOf(rm.get("phase"));
                        re.msfStatus = strOf(rm.get("msfStatus"));
                        re.detail = strOf(rm.get("detail"));
                        it.rawEvents.add(re);
                    }
                }
                r.incidents.add(it);
            }
        }

        List<Object> segs = BotConfigJson.asArray(root.get("segments"));
        if (segs != null) {
            for (int i = 0; i < segs.size(); i++) {
                Map<String, Object> m = BotConfigJson.asObject(segs.get(i));
                if (m == null) continue;
                OnlineSegment sg = new OnlineSegment();
                sg.startAt = longOf(m.get("startAt"));
                sg.status = strOf(m.get("status"));
                sg.startCode = strOf(m.get("startCode"));
                sg.bootId = strOf(m.get("bootId"));
                sg.loginSegmentId = strOf(m.get("loginSegmentId"));
                sg.lastObservedAt = longOf(m.get("lastObservedAt"));
                sg.businessReadyAt = longOf(m.get("businessReadyAt"));
                sg.protocolReadyAt = longOf(m.get("protocolReadyAt"));
                sg.businessEndAt = longOf(m.get("businessEndAt"));
                sg.sampleCount = (int) longOf(m.get("sampleCount"));
                sg.sampleGaps = (int) longOf(m.get("sampleGaps"));
                sg.firstTicketErrorAt = longOf(m.get("firstTicketErrorAt"));
                sg.lastInboundAt = longOf(m.get("lastInboundAt"));
                sg.lastOutboundOkAt = longOf(m.get("lastOutboundOkAt"));
                sg.ticketPendingSamples = (int) longOf(m.get("ticketPendingSamples"));
                sg.terminalWindowErrors = (int) longOf(m.get("terminalWindowErrors"));
                String src = strOf(m.get("endSource"));
                if ("native.lifecycle".equals(src) || "local.ticket_rule".equals(src)) sg.endSource = src;
                sg.errors03 = metric(m,"errors03"); sg.errors04 = metric(m,"errors04");
                sg.missingReceipts = metric(m,"missingReceipts"); sg.consecutive = metric(m,"consecutive");
                sg.heldMs = metric(m,"heldMs"); sg.holdLimit = metric(m,"holdLimit");
                sg.silentMs = metric(m,"silentMs"); sg.silenceLimit = metric(m,"silenceLimit");
                sg.quickAt = longOf(m.get("quickAt")); sg.quickStage = stage(m.get("quickStage"));
                sg.nativeMs = metric(m,"nativeMs");
                String quick = strOf(m.get("quickCode"));
                if (quick.matches("-?[0-9]{1,9}")) sg.quickCode = quick;
                List<Object> points = BotConfigJson.asArray(m.get("points"));
                if (points != null) for (int j=0; j<Math.min(6,points.size()); j++) sg.points[j] = flag(points.get(j));
                sg.endAt = longOf(m.get("endAt"));
                sg.active = boolOf(m.get("active"));
                sg.mainDurationMs = longOf(m.get("mainDurationMs"));
                sg.endReason = strOf(m.get("endReason"));
                sg.hasSuspectedOffline = boolOf(m.get("hasSuspectedOffline"));
                sg.suspectedAt = longOf(m.get("suspectedAt"));
                sg.effectiveDurationMs = longOf(m.get("effectiveDurationMs"));
                sg.suspectedLabel = strOf(m.get("suspectedLabel"));
                r.segments.add(sg);
            }
        }

        List<Object> stats = BotConfigJson.asArray(root.get("codeStats"));
        if (stats != null) {
            for (int i = 0; i < stats.size(); i++) {
                Map<String, Object> m = BotConfigJson.asObject(stats.get(i));
                if (m == null) continue;
                CodeStat cs = new CodeStat();
                cs.codeKey = strOf(m.get("codeKey"));
                cs.code = strOf(m.get("code"));
                cs.titleZh = strOf(m.get("titleZh"));
                cs.domain = strOf(m.get("domain"));
                cs.experimental = boolOf(m.get("experimental"));
                cs.totalHits = (int) longOf(m.get("totalHits"));
                cs.incidentCount = (int) longOf(m.get("incidentCount"));
                cs.lastAt = longOf(m.get("lastAt"));
                cs.followupChecked = (int) longOf(m.get("followupChecked"));
                cs.followupSuspectedOffline = (int) longOf(m.get("followupSuspectedOffline"));
                cs.markedTrueOffline = (int) longOf(m.get("markedTrueOffline"));
                cs.markedSilent = (int) longOf(m.get("markedSilent"));
                cs.markedFalseAlarm = (int) longOf(m.get("markedFalseAlarm"));
                cs.markedManual = (int) longOf(m.get("markedManual"));
                r.codeStats.add(cs);
            }
        }
        return r;
    }

    /** 生成纯文本稳定性统计与错误码观测表（供升级版双轨诊断包使用，Q11）。 */
    public static String formatBundleSummary(Report r) {
        StringBuilder sb = new StringBuilder(4096);
        sb.append("统计窗口：").append(r.rangeDays > 0 ? ("最近 " + r.rangeDays + " 天") : "全部历史")
                .append("（高价值文件 ").append(r.summary.sourceFileCount).append(" 个")
                .append("，高频流量轨 ").append(r.summary.trafficFileCount).append(" 个 / ")
                .append((r.summary.trafficTotalBytes / 1024L)).append(" KB）\n");
        if (r.summary.partial) sb.append("范围不完整，未能解析记录：").append(r.summary.unreadableRecords).append('\n');
        sb.append("高价值事件 ").append(r.summary.totalEvents).append(" 条 · 今日下线记录 ").append(r.summary.todayOffline)
                .append(" · 报错 ").append(r.summary.todayErrors)
                .append("（致命 ").append(r.summary.todayFatal)
                .append(" · 测试观测 ").append(r.summary.todayObserved).append("）")
                .append(" ｜ 累计聚合事故 ").append(r.summary.totalIncidents)
                .append(" · 已标注事故 ").append(r.summary.totalAnnotated)
                .append(" · 未关联标注 ").append(r.unmatchedAnnotations.size()).append('\n');
        sb.append("已闭合登录段记录跨度（非连续在线证明）：中位 ").append(spanText(r.summary.medianOnlineMs))
                .append(" · 最长 ").append(spanText(r.summary.maxOnlineMs)).append('\n');
        sb.append("窗口记录：有收发 ").append(r.summary.silenceNoneCount)
                .append(" · 有入站无成功出站 ").append(r.summary.silentNoReplyCount)
                .append(" · 入站待核 ").append(r.summary.inboundStallCount)
                .append(" · 无收发 ").append(r.summary.quietIdleCount).append('\n');

        sb.append("\n[错误码观测与人工校准榜（Top 15）]\n");
        if (r.codeStats.isEmpty()) {
            sb.append("  （暂无异常或测试观测样本）\n");
        } else {
            int max = Math.min(r.codeStats.size(), 15);
            for (int i = 0; i < max; i++) {
                CodeStat cs = r.codeStats.get(i);
                sb.append("  - ").append(cs.codeKey).append(" [").append(domainLabel(cs.domain)).append("]")
                        .append(cs.experimental ? " [测试观测]" : "")
                        .append("：共 ").append(cs.totalHits).append(" 次（").append(cs.incidentCount).append(" 起事故）");
                if (cs.followupChecked > 0) {
                    sb.append(" · 5m伴随记录 ").append(cs.followupChecked);
                }
                int annTotal = cs.markedTrueOffline + cs.markedSilent + cs.markedFalseAlarm + cs.markedManual;
                if (annTotal > 0) {
                    sb.append(" · 人工标注[真下线=").append(cs.markedTrueOffline)
                            .append(", 静默=").append(cs.markedSilent)
                            .append(", 虚惊=").append(cs.markedFalseAlarm)
                            .append(", 人工=").append(cs.markedManual).append(']');
                }
                sb.append('\n');
            }
        }

        sb.append("\n[近期聚合事故（最近 20 起）]\n");
        if (r.incidents.isEmpty()) {
            sb.append("  （无事故记录）\n");
        } else {
            int max = Math.min(r.incidents.size(), 20);
            for (int i = 0; i < max; i++) {
                Incident it = r.incidents.get(i);
                sb.append("  ").append(i + 1).append(". [").append(fmtTime(it.lastAt)).append("] ")
                        .append(it.titleZh).append(" (").append(it.rawCodeKey).append(" ×").append(it.count).append(")")
                        .append(" · 证据=").append(it.evidence);
                for (Annotation a : it.annotations) sb.append(" · 人工标注=").append(annotationLabelZh(a.label));
                sb.append('\n');
                if (!it.summaryDetail.isEmpty()) sb.append("     详情：").append(cut(it.summaryDetail, 160)).append('\n');
                if (!it.followupSummary.isEmpty()) sb.append("     伴随：").append(cut(it.followupSummary, 160)).append('\n');
            }
        }
        return sb.toString();
    }

    /**
     * 将上游改造后的 /api/incidents/grouped JSON 格式化为双轨诊断包 [2d] 章节（Q7 拍板）。
     * 展示归一化语义码排行与 Top 30 未解决/critical 记录，不挤占底层事件配额。
     */
    public static String formatChatIncidentsForBundle(String groupedJson) {
        if (groupedJson == null || groupedJson.trim().isEmpty()) {
            return "读不到（聊天运行端控制台未连接或未返回）\n";
        }
        Map<String, Object> root;
        try {
            root = BotConfigJson.asObject(BotConfigJson.parse(groupedJson));
        } catch (Throwable ignored) {
            return "解析 /api/incidents/grouped JSON 失败\n";
        }
        if (root == null) return "读不到有效 JSON 对象\n";

        Map<String, Object> status = BotConfigJson.asObject(root.get("status"));
        Map<String, Object> counts = status == null ? null : BotConfigJson.asObject(status.get("counts"));
        Map<String, Object> summary = BotConfigJson.asObject(root.get("summary"));
        Map<String, Object> byPf = summary == null ? null : BotConfigJson.asObject(summary.get("byPlatform"));
        List<Object> groups = BotConfigJson.asArray(root.get("groups"));
        List<Object> controls = BotConfigJson.asArray(root.get("chatControls"));

        StringBuilder sb = new StringBuilder(2048);
        if (counts != null) {
            sb.append("数据库状态（incident-pilot.sqlite）：open=").append(longOf(counts.get("open")))
                    .append(" · critical=").append(longOf(counts.get("critical")))
                    .append(" · acknowledged=").append(longOf(counts.get("acknowledged")))
                    .append(" · resolved=").append(longOf(counts.get("resolved"))).append('\n');
        }
        if (summary != null) {
            sb.append("窗口聚合摘要：").append(longOf(summary.get("totalGroups"))).append(" 组（累计命中 ")
                    .append(longOf(summary.get("totalHits"))).append(" 次 · 未解决 ")
                    .append(longOf(summary.get("openHits"))).append(" 次 · critical ")
                    .append(longOf(summary.get("criticalHits"))).append(" 次）\n");
        }
        if (byPf != null) {
            sb.append("按平台未解决分布：QQ=").append(longOf(byPf.get("qq")))
                    .append(" · B站=").append(longOf(byPf.get("bilibili")))
                    .append(" · 抖音=").append(longOf(byPf.get("douyin")))
                    .append(" · AI核心=").append(longOf(byPf.get("agent"))).append('\n');
        }
        if (controls != null && !controls.isEmpty()) {
            sb.append("单群运行闸门（非 auto）：").append(controls.size()).append(" 个（");
            for (int i = 0; i < Math.min(controls.size(), 10); i++) {
                Map<String, Object> c = BotConfigJson.asObject(controls.get(i));
                if (c == null) continue;
                if (i > 0) sb.append("；");
                sb.append("#").append(i + 1).append('=').append(strOf(c.get("mode")));
            }
            sb.append("）\n");
        }

        if (groups == null || groups.isEmpty()) {
            sb.append("（窗口内暂无未忽略的聊天与 AI 执行错误）\n");
            return sb.toString();
        }
        sb.append("\n[归一化错误分组排行（Top ").append(Math.min(groups.size(), 30)).append("）]\n");
        int n = Math.min(groups.size(), 30);
        for (int i = 0; i < n; i++) {
            Map<String, Object> g = BotConfigJson.asObject(groups.get(i));
            if (g == null) continue;
            sb.append("  ").append(i + 1).append(". [").append(strOf(g.get("severity")))
                    .append('/').append(strOf(g.get("platform")))
                    .append('/').append(strOf(g.get("state"))).append("] ")
                    .append("记录 (")
                    .append(strOf(g.get("semanticCode"))).append(" · src=").append(strOf(g.get("source")))
                    .append(" · ×").append(longOf(g.get("totalHits"))).append(")\n");
        }
        return sb.toString();
    }

    // ================================================================ 6. 内部解析与工具

    private static RawEvent parseEvent(String line) {
        if (line == null) return null;
        String s = line.trim();
        if (s.length() < 2 || s.charAt(0) != '{') return null;
        Object parsed;
        try {
            parsed = BotConfigJson.parse(s);
        } catch (Throwable ignored) {
            return null;
        }
        Map<String, Object> m = BotConfigJson.asObject(parsed);
        if (m == null) return null;
        return eventFrom(m);
    }

    private static String identifier(Object o) {
        if (o instanceof Map || o instanceof List || o instanceof Boolean) return "";
        String value = strOf(o).trim();
        return "unknown".equalsIgnoreCase(value) || "undefined".equals(value) ? "" : value;
    }

    private static RawEvent eventFrom(Map<String, Object> m) {
        RawEvent ev = new RawEvent();
        ev.tsWall = longOf(m.get("tsWall"));
        if (ev.tsWall <= 0) ev.tsWall = longOf(m.get("at"));
        ev.observedAt = longOf(m.get("observedAt"));
        ev.tsMono = longOf(m.get("tsMono"));
        ev.seq = longOf(m.get("seq"));
        ev.id = identifier(m.get("id"));
        ev.bootId = identifier(m.get("bootId"));
        ev.relatedBootId = identifier(m.get("relatedBootId"));
        ev.src = identifier(m.get("src"));
        ev.source = identifier(m.get("source"));
        if (ev.src.isEmpty()) ev.src = ev.source;
        if (ev.src.isEmpty()) ev.src = "unknown";
        if (ev.source.isEmpty()) ev.source = "unknown";
        ev.loginSegmentId = identifier(m.get("loginSegmentId"));
        if (ev.loginSegmentId.isEmpty() && longOf(m.get("v")) >= 2 && m.containsKey("at"))
            ev.loginSegmentId = identifier(m.get("sessionId")); // v2 摘要用匿名登录段作为 sessionId
        ev.incidentId = identifier(m.get("incidentId"));
        ev.operationId = identifier(m.get("operationId"));
        ev.botId = identifier(m.get("botId"));
        ev.deviceId = identifier(m.get("deviceId"));
        ev.platform = identifier(m.get("platform"));
        ev.sourceCode = identifier(m.get("sourceCode"));
        ev.domain = strOf(m.get("domain"));
        ev.kind = strOf(m.get("kind"));
        ev.code = strOf(m.get("code"));
        if (ev.code.isEmpty()) return null;
        // 旧摘要是二次翻译结果，既不是来源码，也不能作登录或故障判据。
        boolean oldMonitor = longOf(m.get("v")) < 2 && m.containsKey("at") && (!m.containsKey("tsWall")
                || m.containsKey("title") || m.containsKey("explain") || m.containsKey("advice"));
        ev.legacySummary = boolOf(m.get("legacySummary")) || oldMonitor || boolOf(m.get("legacy"));
        ev.legacyCode = strOf(m.get("legacyCode"));
        if ("1006501".equals(ev.code) && ev.sourceCode.isEmpty()) ev.legacySummary = true;
        if (!"HISTORICAL_RECORD".equals(ev.code) && ev.legacySummary) {
            ev.legacyCode = ev.code;
            ev.code = "HISTORICAL_RECORD";
            ev.sourceCode = "";
        }
        ev.fp = strOf(m.get("fp"));
        ev.evidenceRef = strOf(m.get("evidenceRef"));
        ev.unknown = strOf(m.get("unknown"));
        if (!ev.legacySummary && "observed".equals(m.get("evidence"))) ev.evidence = "observed";
        else if (!ev.legacySummary && "inferred".equals(m.get("evidence")) && !ev.evidenceRef.trim().isEmpty()) ev.evidence = "inferred";
        if ("unknown".equals(ev.evidence) && ev.unknown.isEmpty()) ev.unknown = "缺少有效证据等级或引用";
        ev.reasonClass = strOf(m.get("reasonClass"));
        ev.decision = strOf(m.get("decision"));
        ev.detail = strOf(m.get("detail"));
        if (oldMonitor) {
            for (String field : new String[]{"title", "explain", "advice"}) {
                String text = strOf(m.get(field));
                if (!text.isEmpty()) ev.detail += " · 历史" + field + "：" + text;
            }
        }
        ev.experimental = boolOf(m.get("experimental"));

        Map<String, Object> rule = BotConfigJson.asObject(m.get("rule"));
        if (rule != null) {
            ev.ruleId = strOf(rule.get("id"));
            ev.threshold = longOf(rule.get("threshold"));
            ev.actualNum = longOf(rule.get("actual"));
            ev.ruleActual = strOf(rule.get("actual"));
        }
        Map<String, Object> snap = BotConfigJson.asObject(m.get("snapshot"));
        if (snap != null) {
            if (ev.relatedBootId.isEmpty()) ev.relatedBootId = identifier(snap.get("relatedBootId"));
            ev.phase = strOf(snap.get("phase"));
            ev.msfStatus = strOf(snap.get("msfStatus"));
            ev.obsErrCode = strOf(snap.get("errCode"));
            ev.obsId = identifier(snap.get("obsId"));
            ev.delta10003 = countOf(snap.get("delta10003"));
            ev.deltaIn = countOf(snap.get("deltaIn"));
            ev.deltaOutOk = countOf(snap.get("deltaOutOk"));
            ev.suspectedSilentOffline = boolOf(snap.get("suspectedSilentOffline"));
            ev.onlineMsSnap = longOf(snap.get("onlineMs"));
            ev.lastInboundAt = longOf(snap.get("lastInboundAt"));
            ev.lastOutboundOkAt = longOf(snap.get("lastOutboundOkAt"));
            ev.ticketPending = boolOf(snap.get("ticketPending"));
            ev.closing = Boolean.TRUE.equals(snap.get("closing"));
            if (ev.code.startsWith("QUICK_LOGIN_")) {
                ev.previousSegment = identifier(snap.get("previousSegmentId"));
                ev.previousIncident = identifier(snap.get("previousIncidentId"));
                ev.previousEnd = longOf(snap.get("previousEndedAt"));
                ev.point = strOf(snap.get("point"));
                ev.quickFlag = flag(snap.get("quickFlag")); ev.quickStage = stage(snap.get("quickStage"));
                ev.nativeMs = metric(snap,"nativeElapsedMs");
            }
            if ("SSO_TICKET_STORM_OFFLINE".equals(ev.code)) {
                ev.consecutive = metric(snap,"count"); ev.silentMs = metric(snap,"inboundSilentMs");
                ev.silenceLimit = metric(snap,"silenceNeedMs");
            }
            ev.noReceipt = "acceptedWithoutReceipt".equals(snap.get("stage"));
            if ("MEDIA_READ_RESULT".equals(ev.code) || "FORWARD_READ_RESULT".equals(ev.code))
                ev.readIssue = strOf(snap.get("stage")).matches("indexMiss|readbackUnverified|noVideo|transferFailed|mediaTimeout|mediaCancelled|mediaIndexChanged|mediaRejected|mediaEmpty|mediaNoLocator|mediaReadError|forwardEmpty|forwardMalformed|forwardOuterRejected|forwardInnerRejected|forwardMissing|forwardUnsupported|forwardTimeout|forwardTimedOut|forwardUnavailable");
        }
        return ev;
    }

    private static int countOf(Object value) {
        double n = BotConfigJson.numOf(value);
        return n >= 0 && n <= Integer.MAX_VALUE && n == (int) n ? (int) n : -1;
    }

    private static Annotation parseAnnotation(String line) {
        if (line == null) return null;
        String s = line.trim();
        if (s.length() < 2 || s.charAt(0) != '{') return null;
        try {
            Map<String, Object> m = BotConfigJson.asObject(BotConfigJson.parse(s));
            if (m == null) return null;
            return annotationFrom(m);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static Annotation annotationFrom(Map<String, Object> m) {
        Annotation a = new Annotation();
        a.incidentKey = strOf(m.get("incidentKey"));
        a.code = strOf(m.get("code"));
        a.label = strOf(m.get("label"));
        a.note = strOf(m.get("note"));
        a.at = longOf(m.get("at"));
        a.by = strOf(m.get("by"));
        return a;
    }

    private static String rawCodeKeyOf(RawEvent ev) {
        String tok = extractErrToken(ev);
        if (!tok.isEmpty() && ("MSF_SSO_ERR".equals(ev.code) || "SSO_ANOMALY_OBSERVED".equals(ev.code) || "OUTBOUND_FAIL".equals(ev.code)
                || ("QUICK_LOGIN_FAILED".equals(ev.code) && "native.quick_login".equals(ev.source) && tok.matches("-?[0-9]{1,9}")))) {
            return ev.code + ":" + tok;
        }
        return ev.code;
    }

    private static String extractErrToken(RawEvent ev) {
        if (!ev.sourceCode.isEmpty()) return ev.sourceCode;
        String value = ev.obsErrCode;
        if (value.isEmpty() && (("MSF_SSO_ERR".equals(ev.code) && "msfSsoErr".equals(ev.ruleId))
                || ("SSO_ANOMALY_OBSERVED".equals(ev.code) && "ssoAnomalyObserve".equals(ev.ruleId))
                || ("OUTBOUND_FAIL".equals(ev.code) && "outboundSendFail".equals(ev.ruleId)))) value = ev.ruleActual;
        return value.matches("-?[0-9]{1,15}") ? value : "";
    }

    private static void readArchiveFile(File f, Report r, List<Annotation> annotations, Set<String> monitorIds) {
        try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) addRecord(line, r, annotations, monitorIds);
        } catch (java.io.IOException | SecurityException err) {
            r.summary.unreadableRecords++;
            r.summary.partial = true;
        }
    }

    private static void addRecord(String line, Report r, List<Annotation> annotations, Set<String> monitorIds) {
        if (line == null || line.trim().isEmpty()) return;
        if (annotations != null) {
            Annotation a = parseAnnotation(line);
            if (a != null && !a.incidentKey.isEmpty()) { annotations.add(a); return; }
        } else {
            RawEvent e = parseEvent(line);
            if (e != null && e.tsWall > 0) {
                if (NOISE_CODES.contains(e.code) || e.tsWall > r.generatedAt
                        || r.rangeDays > 0 && e.tsWall < r.generatedAt - r.rangeDays * DAY_MS) return;
                if (monitorIds != null && !e.id.isEmpty() && !monitorIds.add(e.id)) return;
                r.allEvents.add(e);
                return;
            }
        }
        r.summary.unreadableRecords++;
        r.summary.partial = true;
    }

    private static void readIntMap(Map<String, Object> src, Map<String, Integer> dst) {
        if (src == null) return;
        for (Map.Entry<String, Object> e : src.entrySet()) {
            dst.put(e.getKey(), (int) longOf(e.getValue()));
        }
    }

    public static String fmtDuration(long ms) {
        if (ms <= 0L) return "0 分钟";
        long sec = ms / 1000L;
        if (sec < 60L) return sec + " 秒";
        long min = sec / 60L;
        if (min < 60L) return min + " 分钟";
        long h = min / 60L;
        long m = min % 60L;
        if (h < 24L) return h + " 小时" + (m > 0 ? (" " + m + " 分") : "");
        long d = h / 24L;
        long rh = h % 24L;
        return d + " 天" + (rh > 0 ? (" " + rh + " 小时") : "");
    }

    public static String fmtTime(long ts) {
        if (ts <= 0L) return "未知";
        return new SimpleDateFormat("MM-dd HH:mm:ss", Locale.US).format(new Date(ts));
    }

    private static String dayKeyOf(long ts) {
        if (ts <= 0L) return "";
        return new SimpleDateFormat("yyyyMMdd", Locale.US).format(new Date(ts));
    }

    private static String extractDayKey(String fileName) {
        int dot = fileName.lastIndexOf('.');
        if (dot < 8) return "";
        String tail = fileName.substring(dot - 8, dot);
        for (int i = 0; i < 8; i++) {
            char c = tail.charAt(i);
            if (c < '0' || c > '9') return "";
        }
        return tail;
    }

    public static String spanText(long ms) { return ms > 0 ? fmtDuration(ms) : "未知"; }

    private static String strOf(Object o) {
        if (o == null) return "";
        String s = String.valueOf(o);
        return "null".equals(s) ? "" : s;
    }

    private static long longOf(Object o) {
        double d = BotConfigJson.numOf(o);
        return Double.isNaN(d) ? 0L : (long) d;
    }

    private static boolean boolOf(Object o) {
        if (o instanceof Boolean) return ((Boolean) o).booleanValue();
        return "true".equalsIgnoreCase(String.valueOf(o));
    }

    private static String nz(String s) { return s == null ? "" : s; }

    private static String cut(String s, int max) {
        if (s == null || s.length() <= max) return nz(s);
        return s.substring(0, Math.max(0, max - 1)) + "…";
    }
}
