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
 *   <li>双口径在线台账（Q14）：以登录/真实离线为主轴，同时标示期间疑似/人工确认的静默下线与估算有效在线时长；</li>
 *   <li>人工标注（Q16）：4 档快速标签 + 备注持久化至 {@code annotations.jsonl}，并实时反哺错误码观测榜与归属三分类。</li>
 * </ul>
 */
public final class HealthArchiveEngine {

    public static final String LABEL_TRUE_OFFLINE = "true_offline";
    public static final String LABEL_SILENT_NO_REPLY = "silent_no_reply";
    public static final String LABEL_FALSE_ALARM = "false_alarm";
    public static final String LABEL_MANUAL_OP = "manual_op";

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

    private static final long MERGE_WINDOW_MS = 15L * 60_000L;
    private static final long DAY_MS = 24L * 3600_000L;

    private static final Set<String> NOISE_CODES = new HashSet<String>(Arrays.asList(
            "INBOUND_BATCH", "INBOUND_MESSAGE", "INBOUND_PROCESSED",
            "OUTBOUND_ATTEMPT", "OUTBOUND_OK", "PROBE_OK",
            "EVENT_DROPPED_SAMPLE", "SELFCHECK_SAMPLE", "TRAFFIC_MINUTE"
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
        if ("KICKED_OFFLINE".equals(c)) {
            return new Meta("收到 QQ 平台下线通知", DOMAIN_QQ_AUTH, SEV_FATAL, ATTR_EXTERNAL,
                    false, true, true, "请核对原始平台通知；此处不推断触发原因，需要时手动获取二维码。");
        }
        if ("TOKEN_EXPIRED".equals(c)) {
            return new Meta("QQ 会话或快登票据失效（待人工登录）", DOMAIN_QQ_AUTH, SEV_FATAL, ATTR_UNKNOWN,
                    false, true, true, "票据失败不等同于收到平台踢线通知。请按需手动获取二维码。");
        }
        if ("SSO_TICKET_STORM_OFFLINE".equals(c)) {
            return new Meta("QQ 连续票据错误达到会话停止条件", DOMAIN_QQ_AUTH, SEV_WARN, ATTR_UNKNOWN,
                    false, false, true, "见连续票据错误和最后收发时间；平台原因待核对。");
        }
        if ("QR_SESSION_FAILED".equals(c)) {
            return new Meta("扫码授权未完成", DOMAIN_QQ_AUTH, SEV_WARN, ATTR_EXTERNAL,
                    false, false, true, "详情含错误类型、错误码与腾讯返回的原文；请核对 QQ 客户端版本后手动重试。");
        }
        if ("QQ_PROCESS_STOPPED_AWAITING_USER".equals(c)) {
            return new Meta("QQ 进程按设计停止，等待人工登录", DOMAIN_PROCESS, SEV_INFO, ATTR_INTERNAL,
                    false, false, false, "这是对本次会话故障的本地处理动作；不是新增的一次异常崩溃或掉线。");
        }
        if ("VERIFY_REQUIRED".equals(c)) {
            return new Meta("QQ 登录触发安全验证/滑块", DOMAIN_QQ_AUTH, SEV_FATAL, ATTR_EXTERNAL,
                    false, true, true, "请打开 QQ 页完成安全验证或改用扫码登录。");
        }
        if ("MANUAL_LOGIN_REQUIRED".equals(c)) {
            return new Meta("QQ 需要人工登录恢复", DOMAIN_QQ_AUTH, SEV_WARN, ATTR_EXTERNAL,
                    false, true, false, "当前无可用快登入口，请在启动页选择扫码或账密登录。");
        }
        if ("QUICK_LOGIN_FAILED".equals(c) || "PASSWORD_LOGIN_FAILED".equals(c)) {
            return new Meta("QUICK_LOGIN_FAILED".equals(c) ? "QQ 免扫码快登失败" : "QQ 账密登录失败",
                    DOMAIN_QQ_AUTH, SEV_WARN, ATTR_EXTERNAL, false, true, true,
                    "可改用二维码扫码登录；避免短时间连续重试触发风控。");
        }
        if ("SSO_ANOMALY_OBSERVED".equals(c)) {
            return new Meta("[测试观测] 捕获底层 SSO 异常码", DOMAIN_QQ_AUTH, SEV_OBSERVE, ATTR_UNKNOWN,
                    true, false, true, "测试功能：未擅自改动在线状态，系统正追踪后续 5 分钟伴随现象；若确已掉线请点击下方人工标注。");
        }
        if ("SSO_ANOMALY_FOLLOWUP".equals(c)) {
            return new Meta("[测试观测] 5 分钟伴随现象汇总", DOMAIN_QQ_AUTH, SEV_OBSERVE, ATTR_UNKNOWN,
                    true, false, false, "请结合 5 分钟内 -10003 频次与入站增量手工标注，帮助后续正式定案该错误码。");
        }
        if ("MSF_SSO_ERR".equals(c)) {
            boolean is4 = rawDetail != null && rawDetail.contains("-10004");
            return new Meta(is4 ? "[测试观测] MSF 底层错码 -10004" : "[测试观测] MSF 底层会话错误",
                    DOMAIN_QQ_AUTH, is4 ? SEV_OBSERVE : SEV_WARN, ATTR_UNKNOWN,
                    true, false, true, "测试观测阶段不强行归因；请结合伴随现象与实际收发状态按需人工标注。");
        }
        if ("MSF_STATUS_CHANGE".equals(c)) {
            return new Meta("MSF 长连接状态变化", DOMAIN_QQ_AUTH, SEV_INFO, ATTR_EXTERNAL,
                    false, false, false, "偶发短时断链属网络波动；若持续断开且无入站，将由有限模式克制处理。");
        }
        if ("SILENT_NO_REPLY".equals(c)) {
            return new Meta("60 分钟有入站零出站（静默不说话）", DOMAIN_QQ_CHAT, SEV_WARN, ATTR_INTERNAL,
                    false, false, true, "请下钻查看归类（未尝试/发送失败/被限流/已处理但跳过）及近期 AI 核心错误。");
        }
        if ("INBOUND_STALL_SUSPECT".equals(c)) {
            return new Meta("疑似入站消息停滞（推断）", DOMAIN_QQ_CHAT, SEV_WARN, ATTR_UNKNOWN,
                    false, false, true, "本机无法直接证实远端群聊有无新消息，请结合手机 QQ 对照确认。");
        }
        if ("SILENCE_NONE".equals(c)) {
            return new Meta("周期结算正常（有来有回）", DOMAIN_QQ_CHAT, SEV_INFO, ATTR_UNKNOWN,
                    false, false, false, "在线收发均正常。");
        }
        if ("QUIET_IDLE".equals(c)) {
            return new Meta("周期安静空闲（无入站无出站）", DOMAIN_QQ_CHAT, SEV_INFO, ATTR_UNKNOWN,
                    false, false, false, "通常对应半夜无人发言时段，属正常静默记录。");
        }
        if ("OUTBOUND_FAIL".equals(c)) {
            return new Meta("QQ 消息发送失败", DOMAIN_QQ_CHAT, SEV_WARN, ATTR_EXTERNAL,
                    false, false, true, "请查看错误码（1400/1504/超时/媒体路径）确认是否为群禁言、风控或图片异常。");
        }
        if ("OUTBOUND_BLOCKED".equals(c)) {
            return new Meta("QQ 消息发送被限流/拦截", DOMAIN_QQ_CHAT, SEV_WARN, ATTR_INTERNAL,
                    false, false, true, "触发了防刷屏限流或权限拦截，可在配置页调整发送保护参数。");
        }
        if ("LOCAL_FREEZE".equals(c)) {
            return new Meta("容器心跳停更（本地进程假死）", DOMAIN_PROCESS, SEV_FATAL, ATTR_INTERNAL,
                    false, true, true, "进程可能卡死或被系统冻结；请检查电池白名单或手动「关闭 QQ → 打开 QQ」。");
        }
        if ("LOCAL_FREEZE_CLEARED".equals(c)) {
            return new Meta("容器心跳已恢复正常", DOMAIN_PROCESS, SEV_INFO, ATTR_INTERNAL,
                    false, false, false, "本地心跳恢复更新。");
        }
        if ("BOT_EXIT_ABNORMAL".equals(c)) {
            return new Meta("QQ 容器进程异常退出", DOMAIN_PROCESS, SEV_FATAL, ATTR_INTERNAL,
                    false, true, true, "rc=137 通常为系统杀后台或 OOM；请检查省电白名单与内存占用。");
        }
        if ("AGENT_EXIT_ABNORMAL".equals(c)) {
            return new Meta("主 Agent 运行端异常退出", DOMAIN_PROCESS, SEV_WARN, ATTR_INTERNAL,
                    false, false, true, "容器已自动尝试 5 秒后拉起 Agent；若反复崩溃请导出诊断包排查。");
        }
        if ("WATCHDOG_FUSE_TRIPPED".equals(c)) {
            return new Meta("保活闹钟触发当日熔断", DOMAIN_PROCESS, SEV_FATAL, ATTR_INTERNAL,
                    false, true, true, "当日被系统频繁杀后台已达上限，已停止自动拉起，请检查电池与后台保活设置。");
        }
        if ("WATCHDOG_QUICK_RESTART".equals(c) || "WATCHDOG_WAKE".equals(c)
                || "WATCHDOG_NOTIFY_OFFLINE".equals(c) || "CONSOLE_WATCHDOG_RESTART".equals(c)) {
            String t = "WATCHDOG_QUICK_RESTART".equals(c) ? "有限模式触发免扫码重拉"
                    : ("WATCHDOG_WAKE".equals(c) ? "触发温和唤醒会话"
                    : ("CONSOLE_WATCHDOG_RESTART".equals(c) ? "控制台看门狗重启 Agent" : "看门狗放弃自愈并通知人工"));
            return new Meta(t, DOMAIN_PROCESS, "WATCHDOG_NOTIFY_OFFLINE".equals(c) ? SEV_FATAL : SEV_WARN,
                    ATTR_INTERNAL, false, "WATCHDOG_NOTIFY_OFFLINE".equals(c), !"WATCHDOG_WAKE".equals(c),
                    "属于保活机制留痕；可展开前后 5 分钟上下文确认触发原因。");
        }
        if ("USER_STOP_QQ".equals(c) || "USER_START_QQ".equals(c)) {
            return new Meta("USER_STOP_QQ".equals(c) ? "用户手动关闭 QQ" : "用户手动打开 QQ",
                    DOMAIN_PROCESS, SEV_INFO, ATTR_MANUAL, false, "USER_STOP_QQ".equals(c), false,
                    "属于人工主动操作记录，已归入「人工操作」分类。");
        }
        if ("BILI_SESSION_EXPIRED".equals(c) || "BILI_ERROR".equals(c)) {
            return new Meta("BILI_SESSION_EXPIRED".equals(c) ? "B 站登录态已失效" : "B 站协议运行异常",
                    DOMAIN_PLATFORM, SEV_WARN, ATTR_EXTERNAL, false, "BILI_SESSION_EXPIRED".equals(c), true,
                    "请前往 B 站账号页重新扫码、官网登录或导入有效 Cookie。");
        }
        if ("DOUYIN_SESSION_EXPIRED".equals(c) || "DOUYIN_ERROR".equals(c)) {
            return new Meta("DOUYIN_SESSION_EXPIRED".equals(c) ? "抖音登录态已失效" : "抖音协议运行异常",
                    DOMAIN_PLATFORM, SEV_WARN, ATTR_EXTERNAL, false, "DOUYIN_SESSION_EXPIRED".equals(c), true,
                    "请前往抖音页重新登录或核验 Cookie。");
        }
        if ("AGENT_LLM_FAIL".equals(c)) {
            return new Meta("AI 大模型调用失败（重试/兜底耗尽）", DOMAIN_AGENT, SEV_WARN, ATTR_EXTERNAL,
                    false, false, true, "请检查模型渠道余额/限流/网络或配置备用兜底模型。");
        }
        if ("AGENT_TOOL_FAIL".equals(c)) {
            return new Meta("AI 工具执行抛错", DOMAIN_AGENT, SEV_WARN, ATTR_INTERNAL,
                    false, false, true, "请展开详情查看具体工具名与报错信息。");
        }
        if ("AGENT_MEMORY_ERR".equals(c)) {
            return new Meta("长期记忆召回或提炼异常", DOMAIN_AGENT, SEV_WARN, ATTR_INTERNAL,
                    false, false, true, "不影响正常聊天，可排查向量模型配置或 SQLite 权限。");
        }
        if ("AGENT_SEND_BLOCKED".equals(c) || "AGENT_SEND_FAIL".equals(c)) {
            return new Meta("AGENT_SEND_BLOCKED".equals(c) ? "Agent 发送频率触达保护上限" : "Agent 出站消息最终发送失败",
                    DOMAIN_AGENT, SEV_WARN, "AGENT_SEND_BLOCKED".equals(c) ? ATTR_INTERNAL : ATTR_EXTERNAL,
                    false, false, true, "若频发请检查发送间隔/限流阈值或底层协议通道状态。");
        }
        if ("CONFIG_CHANGED".equals(c)) {
            return new Meta("保活/监测配置参数已变更", DOMAIN_SYSTEM, SEV_INFO, ATTR_MANUAL,
                    false, false, false, "参数变更已留痕，历史对比请以此时间点为界。");
        }
        if ("SELFCHECK_FLIP".equals(c)) {
            return new Meta("系统保活自检项状态变化", DOMAIN_SYSTEM, SEV_WARN, ATTR_INTERNAL,
                    false, false, false, "手机省电/网络/权限等保活项发生变动，建议回健康中心一键修复。");
        }
        if ("ONLINE_SEGMENT_START".equals(c) || "ONLINE_SEGMENT_END".equals(c) || "BOOT".equals(c)) {
            String t = "ONLINE_SEGMENT_START".equals(c) ? "进入在线会话段"
                    : ("ONLINE_SEGMENT_END".equals(c) ? "结束在线会话段" : "容器健康基座启动");
            return new Meta(t, DOMAIN_SYSTEM, SEV_INFO, ATTR_UNKNOWN, false, false, false, "生命周期基线记录。");
        }
        String fallbackDomain = "agent".equals(src) ? DOMAIN_AGENT : DOMAIN_SYSTEM;
        return new Meta(c.isEmpty() ? "未命名事件" : ("观测事件 · " + c), fallbackDomain, SEV_INFO, ATTR_UNKNOWN,
                false, false, false, "可展开原始参数或导出诊断包供 AI 进一步排查。");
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
        return "";
    }

    public static String attributionLabelZh(String attr) {
        if (ATTR_EXTERNAL.equals(attr)) return "外部平台/网络";
        if (ATTR_INTERNAL.equals(attr)) return "自家程序/保活";
        if (ATTR_MANUAL.equals(attr)) return "人工操作";
        return "待定/观测中";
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
        public long seq;
        public String id = "";
        public String bootId = "";
        public String src = "";
        public String domain = "";
        public String kind = "";
        public String code = "";
        public String fp = "";
        public String evidence = "";
        public String evidenceRef = "";
        public String unknown = "";
        public String reasonClass = "";
        public String decision = "";
        public String ruleId = "";
        public String ruleActual = "";
        public long threshold;
        public long actualNum;
        public String phase = "";
        public String msfStatus = "";
        public String detail = "";
        public boolean experimental;
        // 测试伴随观测字段
        public String obsErrCode = "";
        public int delta10003;
        public int deltaIn;
        public int deltaOutOk;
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
        public final List<RawEvent> rawEvents = new ArrayList<RawEvent>();
    }

    public static final class OnlineSegment {
        public long startAt;
        public long endAt; // 0 表示仍在当前段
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
        public final List<Incident> incidents = new ArrayList<Incident>(); // 最新在前
        public final List<OnlineSegment> segments = new ArrayList<OnlineSegment>(); // 最新在前
        public final List<CodeStat> codeStats = new ArrayList<CodeStat>(); // 按出现次数降序
        public final List<RawEvent> allEvents = new ArrayList<RawEvent>(); // 时间升序，供 5m 上下文下钻
    }

    // ================================================================ 3. 文件加载与双轨解析

    /** 从 healthDir 加载最近 rangeDays 天（<=0 表示全部历史）的高价值事故与人工标注。 */
    public static Report loadFromDir(File healthDir, int rangeDays, long nowMs) {
        List<String> eventLines = new ArrayList<String>();
        List<String> annLines = new ArrayList<String>();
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
                String minDay = rangeDays > 0 ? dayKeyOf(nowMs - (long) (rangeDays - 1) * DAY_MS) : "";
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
                        readLinesSafe(f, annLines, 2000);
                        continue;
                    }
                    boolean isHighValue = (name.startsWith("events-")
                            || name.startsWith("android-events-")
                            || name.startsWith("agent-events-")) && name.endsWith(".jsonl");
                    if (!isHighValue) continue;
                    if (!minDay.isEmpty()) {
                        String dk = extractDayKey(name);
                        if (!dk.isEmpty() && dk.compareTo(minDay) < 0) continue;
                    }
                    sourceFiles++;
                    readHighValueLinesFiltered(f, eventLines, 8000);
                }
            }
        }

        Report r = parseRecords(eventLines, annLines, rangeDays, nowMs);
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
        Report report = new Report();
        report.generatedAt = nowMs;
        report.rangeDays = rangeDays;
        initBuckets(report.summary);

        // 1) 解析人工标注（按 incidentKey 取最新生效）
        Map<String, Annotation> annMap = new HashMap<String, Annotation>();
        if (annotationLines != null) {
            for (int i = 0; i < annotationLines.size(); i++) {
                Annotation a = parseAnnotation(annotationLines.get(i));
                if (a == null || a.incidentKey.isEmpty()) continue;
                Annotation old = annMap.get(a.incidentKey);
                if (old == null || a.at >= old.at) annMap.put(a.incidentKey, a);
            }
        }

        // 2) 解析全部高价值事件
        long minTs = rangeDays > 0 ? (nowMs - (long) rangeDays * DAY_MS) : 0L;
        if (eventLines != null) {
            for (int i = 0; i < eventLines.size(); i++) {
                RawEvent ev = parseEvent(eventLines.get(i));
                if (ev == null) continue;
                if (NOISE_CODES.contains(ev.code)) continue;
                if (minTs > 0 && ev.tsWall > 0 && ev.tsWall < minTs) continue;
                report.allEvents.add(ev);
            }
        }
        Collections.sort(report.allEvents, new Comparator<RawEvent>() {
            @Override public int compare(RawEvent a, RawEvent b) {
                if (a.tsWall != b.tsWall) return a.tsWall < b.tsWall ? -1 : 1;
                if (a.seq != b.seq) return a.seq < b.seq ? -1 : 1;
                return 0;
            }
        });

        // 3) 聚合为事故卡片（连环报错在 15m 窗口内自动归并，Q4）
        List<Incident> ascIncidents = aggregateIncidents(report.allEvents, annMap);

        // 4) 构建双口径在线时长台账（Q14）
        List<OnlineSegment> ascSegments = buildOnlineSegments(report.allEvents, ascIncidents, nowMs);

        // 5) 汇总错误码观测榜（Q7 + Q16）
        List<CodeStat> stats = buildCodeStats(report.allEvents, ascIncidents);

        // 6) 统计总览（Q8）
        computeSummary(report.summary, report.allEvents, ascIncidents, ascSegments, nowMs);

        // 最新在前输出
        for (int i = ascIncidents.size() - 1; i >= 0; i--) report.incidents.add(ascIncidents.get(i));
        for (int i = ascSegments.size() - 1; i >= 0; i--) report.segments.add(ascSegments.get(i));
        report.codeStats.addAll(stats);
        return report;
    }

    private static List<Incident> aggregateIncidents(List<RawEvent> ascEvents, Map<String, Annotation> annMap) {
        List<Incident> out = new ArrayList<Incident>();
        // 把 SSO_ANOMALY_FOLLOWUP 关联回前面最近的 SSO_ANOMALY_OBSERVED / MSF_SSO_ERR 事故卡
        for (int i = 0; i < ascEvents.size(); i++) {
            RawEvent ev = ascEvents.get(i);
            // 纯在线段边界和启动事件进入在线台账，不污染事故列表（除非需要单独审计）
            if ("ONLINE_SEGMENT_START".equals(ev.code) || "ONLINE_SEGMENT_END".equals(ev.code)
                    || "BOOT".equals(ev.code) || "SILENCE_NONE".equals(ev.code) || "QUIET_IDLE".equals(ev.code)) {
                continue;
            }
            if ("SSO_ANOMALY_FOLLOWUP".equals(ev.code)) {
                Incident target = findRecentObservationIncident(out, ev.obsErrCode, ev.tsWall);
                if (target != null) {
                    target.rawEvents.add(ev);
                    target.lastAt = Math.max(target.lastAt, ev.tsWall);
                    target.followupSummary = ev.detail;
                    if (ev.suspectedSilentOffline) target.suspectedSilentOffline = true;
                    continue;
                }
            }

            Meta meta = metaOf(ev.code, ev.detail, ev.src);
            String domain = !ev.domain.isEmpty() ? ev.domain : meta.domain;
            String codeKey = rawCodeKeyOf(ev);
            Incident mergeInto = findMergeTarget(out, ev, codeKey);
            if (mergeInto != null) {
                mergeInto.count += 1;
                mergeInto.lastAt = Math.max(mergeInto.lastAt, ev.tsWall);
                if (mergeInto.rawEvents.size() < 40) mergeInto.rawEvents.add(ev);
                if (!ev.detail.isEmpty() && mergeInto.summaryDetail.isEmpty()) mergeInto.summaryDetail = ev.detail;
                if (ev.experimental) mergeInto.experimental = true;
                continue;
            }

            Incident inc = new Incident();
            inc.code = ev.code;
            inc.rawCodeKey = codeKey;
            inc.incidentKey = codeKey + "@" + (ev.tsWall / 60_000L);
            inc.titleZh = meta.titleZh;
            inc.domain = domain;
            inc.severity = meta.severity;
            inc.attribution = meta.attribution;
            inc.experimental = ev.experimental || meta.experimental;
            inc.isOffline = meta.isOfflineEvent;
            inc.isError = meta.isErrorEvent;
            inc.firstAt = ev.tsWall;
            inc.lastAt = ev.tsWall;
            inc.count = 1;
            inc.evidence = ev.evidence.isEmpty() ? "observed" : ev.evidence;
            inc.evidenceRef = ev.evidenceRef;
            inc.unknown = ev.unknown;
            inc.adviceZh = meta.adviceZh;
            inc.summaryDetail = ev.detail;
            inc.suspectedSilentOffline = ev.suspectedSilentOffline || ("SSO_ANOMALY_OBSERVED".equals(ev.code) && "-10004".equals(ev.ruleActual));
            inc.rawEvents.add(ev);

            Annotation ann = annMap.get(inc.incidentKey);
            if (ann != null) {
                inc.annotation = ann;
                applyAnnotationOverride(inc, ann);
            }
            out.add(inc);
        }
        return out;
    }

    private static void applyAnnotationOverride(Incident inc, Annotation ann) {
        if (LABEL_MANUAL_OP.equals(ann.label)) {
            inc.attribution = ATTR_MANUAL;
        } else if (LABEL_TRUE_OFFLINE.equals(ann.label)) {
            inc.suspectedSilentOffline = true;
            inc.attribution = ATTR_EXTERNAL;
        } else if (LABEL_SILENT_NO_REPLY.equals(ann.label)) {
            inc.attribution = ATTR_INTERNAL;
        } else if (LABEL_FALSE_ALARM.equals(ann.label)) {
            inc.suspectedSilentOffline = false;
        }
    }

    private static Incident findRecentObservationIncident(List<Incident> list, String errCode, long tsWall) {
        for (int i = list.size() - 1; i >= 0; i--) {
            Incident inc = list.get(i);
            if (tsWall - inc.firstAt > 10L * 60_000L) break;
            if ("SSO_ANOMALY_OBSERVED".equals(inc.code)
                    || ("MSF_SSO_ERR".equals(inc.code) && (errCode.isEmpty() || inc.rawCodeKey.endsWith(errCode)))) {
                return inc;
            }
        }
        return null;
    }

    private static Incident findMergeTarget(List<Incident> list, RawEvent ev, String codeKey) {
        for (int i = list.size() - 1; i >= 0; i--) {
            Incident prev = list.get(i);
            if (ev.tsWall - prev.lastAt > MERGE_WINDOW_MS) break;
            if (codeKey.equals(prev.rawCodeKey)) return prev;
            // 把紧跟在 -10004 测试观测后的连环 -10003 自动折叠到同一张观测事故卡
            if ("MSF_SSO_ERR".equals(ev.code) && "-10003".equals(extractErrToken(ev))
                    && ("SSO_ANOMALY_OBSERVED".equals(prev.code) || "MSF_SSO_ERR:-10004".equals(prev.rawCodeKey))) {
                return prev;
            }
        }
        return null;
    }

    private static List<OnlineSegment> buildOnlineSegments(List<RawEvent> ascEvents, List<Incident> ascIncidents, long nowMs) {
        List<OnlineSegment> segs = new ArrayList<OnlineSegment>();
        OnlineSegment cur = null;

        for (int i = 0; i < ascEvents.size(); i++) {
            RawEvent ev = ascEvents.get(i);
            if ("ONLINE_SEGMENT_START".equals(ev.code)) {
                if (cur != null && cur.active) {
                    cur.endAt = ev.tsWall;
                    cur.active = false;
                    cur.mainDurationMs = Math.max(0L, cur.endAt - cur.startAt);
                    if (cur.endReason.isEmpty()) cur.endReason = "新会话启动/前段未正常闭合";
                }
                cur = new OnlineSegment();
                cur.startAt = ev.tsWall;
                cur.active = true;
                segs.add(cur);
            } else if ("ONLINE_SEGMENT_END".equals(ev.code) || "KICKED_OFFLINE".equals(ev.code)
                    || "TOKEN_EXPIRED".equals(ev.code) || "BOT_EXIT_ABNORMAL".equals(ev.code)
                    || "USER_STOP_QQ".equals(ev.code)) {
                if (cur != null && cur.active) {
                    cur.endAt = ev.tsWall;
                    cur.active = false;
                    cur.mainDurationMs = Math.max(0L, cur.endAt - cur.startAt);
                    cur.endReason = metaOf(ev.code, ev.detail, ev.src).titleZh;
                }
            }
        }
        if (cur != null && cur.active) {
            cur.mainDurationMs = Math.max(0L, nowMs - cur.startAt);
        }

        // Q14 双口径叠加：把期间出现的「测试观测疑似静默下线」或人工标注「确系真下线」标到所属在线段上
        for (int s = 0; s < segs.size(); s++) {
            OnlineSegment seg = segs.get(s);
            long segEnd = seg.active ? nowMs : seg.endAt;
            for (int j = 0; j < ascIncidents.size(); j++) {
                Incident inc = ascIncidents.get(j);
                if (inc.firstAt < seg.startAt || inc.firstAt > segEnd) continue;
                boolean userConfirmed = inc.annotation != null && LABEL_TRUE_OFFLINE.equals(inc.annotation.label);
                boolean userFalseAlarm = inc.annotation != null && LABEL_FALSE_ALARM.equals(inc.annotation.label);
                if (userFalseAlarm) continue;
                if (userConfirmed || inc.suspectedSilentOffline) {
                    if (!seg.hasSuspectedOffline || inc.firstAt < seg.suspectedAt) {
                        seg.hasSuspectedOffline = true;
                        seg.suspectedAt = inc.firstAt;
                        seg.effectiveDurationMs = Math.max(0L, inc.firstAt - seg.startAt);
                        seg.suspectedLabel = userConfirmed
                                ? ("人工确认真下线(" + inc.rawCodeKey + ")")
                                : ("测试观测疑似静默下线(" + inc.rawCodeKey + ")");
                    }
                }
            }
        }
        return segs;
    }

    private static List<CodeStat> buildCodeStats(List<RawEvent> ascEvents, List<Incident> ascIncidents) {
        Map<String, CodeStat> map = new LinkedHashMap<String, CodeStat>();
        for (int i = 0; i < ascIncidents.size(); i++) {
            Incident inc = ascIncidents.get(i);
            CodeStat cs = map.get(inc.rawCodeKey);
            if (cs == null) {
                cs = new CodeStat();
                cs.codeKey = inc.rawCodeKey;
                cs.code = inc.code;
                cs.titleZh = inc.titleZh;
                cs.domain = inc.domain;
                cs.experimental = inc.experimental;
                map.put(inc.rawCodeKey, cs);
            }
            cs.incidentCount += 1;
            cs.totalHits += inc.count;
            cs.lastAt = Math.max(cs.lastAt, inc.lastAt);
            if (!inc.followupSummary.isEmpty()) {
                cs.followupChecked += 1;
                if (inc.suspectedSilentOffline) cs.followupSuspectedOffline += 1;
            }
            if (inc.annotation != null) {
                if (LABEL_TRUE_OFFLINE.equals(inc.annotation.label)) cs.markedTrueOffline += 1;
                else if (LABEL_SILENT_NO_REPLY.equals(inc.annotation.label)) cs.markedSilent += 1;
                else if (LABEL_FALSE_ALARM.equals(inc.annotation.label)) cs.markedFalseAlarm += 1;
                else if (LABEL_MANUAL_OP.equals(inc.annotation.label)) cs.markedManual += 1;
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
        String todayDay = dayKeyOf(nowMs);
        long weekStart = nowMs - 7L * DAY_MS;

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
            boolean inToday = todayDay.equals(dayKeyOf(inc.lastAt));
            boolean inWeek = inc.lastAt >= weekStart;
            boolean countsOffline = inc.isOffline
                    || (inc.annotation != null && LABEL_TRUE_OFFLINE.equals(inc.annotation.label));
            if (countsOffline) {
                sum.totalOffline++;
                if (inToday) sum.todayOffline++;
                if (inWeek) sum.weekOffline++;
            }
            if (inc.isError) {
                sum.totalErrors += inc.count;
                if (inToday) sum.todayErrors += inc.count;
                if (inWeek) sum.weekErrors += inc.count;
            }
            if (inToday && SEV_FATAL.equals(inc.severity)) sum.todayFatal++;
            if (inToday && inc.experimental) sum.todayObserved++;
            if (inc.suspectedSilentOffline) sum.totalSuspectedOffline++;
            if (inc.annotation != null) sum.totalAnnotated++;

            incMap(sum.byDomain, inc.domain);
            incMap(sum.byAttribution, inc.attribution);
        }

        List<Long> durations = new ArrayList<Long>();
        for (int i = 0; i < ascSegments.size(); i++) {
            OnlineSegment seg = ascSegments.get(i);
            long eff = seg.hasSuspectedOffline ? seg.effectiveDurationMs : seg.mainDurationMs;
            if (seg.active) {
                sum.currentOnlineMs = eff;
            }
            if (eff > 0L) {
                durations.add(eff);
                if (eff > sum.maxOnlineMs) sum.maxOnlineMs = eff;
            }
        }
        if (!durations.isEmpty()) {
            Collections.sort(durations);
            sum.medianOnlineMs = durations.get(durations.size() / 2);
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

    /** 将聚合报告序列化为紧凑 JSON（供远程 P2P health.archive RPC 传输，零 org.json 依赖）。 */
    public static String toCompactJson(Report r, int maxIncidents, int maxSegments, int maxCodeStats) {
        Map<String, Object> root = new LinkedHashMap<String, Object>();
        root.put("generatedAt", r.generatedAt);
        root.put("rangeDays", r.rangeDays);

        Map<String, Object> s = new LinkedHashMap<String, Object>();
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
            if (it.annotation != null) {
                Map<String, Object> am = new LinkedHashMap<String, Object>();
                am.put("label", it.annotation.label);
                am.put("note", it.annotation.note);
                am.put("at", it.annotation.at);
                am.put("by", it.annotation.by);
                m.put("annotation", am);
            }
            List<Object> sub = new ArrayList<Object>();
            int subMax = Math.min(it.rawEvents.size(), 10);
            for (int k = 0; k < subMax; k++) {
                RawEvent re = it.rawEvents.get(k);
                Map<String, Object> rm = new LinkedHashMap<String, Object>();
                rm.put("tsWall", re.tsWall);
                rm.put("code", re.code);
                rm.put("evidence", re.evidence);
                rm.put("phase", re.phase);
                rm.put("msfStatus", re.msfStatus);
                rm.put("detail", cut(re.detail, 140));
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

    /** 从远程 P2P RPC 返回的 JSON 还原 Report 对象。 */
    public static Report fromCompactJson(String json) {
        Report r = new Report();
        initBuckets(r.summary);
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

        Map<String, Object> s = BotConfigJson.asObject(root.get("summary"));
        if (s != null) {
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
                it.evidenceRef = strOf(m.get("evidenceRef"));
                it.unknown = strOf(m.get("unknown"));
                it.adviceZh = strOf(m.get("adviceZh"));
                it.summaryDetail = strOf(m.get("summaryDetail"));
                it.followupSummary = strOf(m.get("followupSummary"));
                it.suspectedSilentOffline = boolOf(m.get("suspectedSilentOffline"));
                Map<String, Object> am = BotConfigJson.asObject(m.get("annotation"));
                if (am != null) {
                    Annotation a = new Annotation();
                    a.incidentKey = it.incidentKey;
                    a.code = it.code;
                    a.label = strOf(am.get("label"));
                    a.note = strOf(am.get("note"));
                    a.at = longOf(am.get("at"));
                    a.by = strOf(am.get("by"));
                    it.annotation = a;
                }
                List<Object> sub = BotConfigJson.asArray(m.get("rawEvents"));
                if (sub != null) {
                    for (int k = 0; k < sub.size(); k++) {
                        Map<String, Object> rm = BotConfigJson.asObject(sub.get(k));
                        if (rm == null) continue;
                        RawEvent re = new RawEvent();
                        re.tsWall = longOf(rm.get("tsWall"));
                        re.code = strOf(rm.get("code"));
                        re.evidence = strOf(rm.get("evidence"));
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
        sb.append("下线与报错：今日下线 ").append(r.summary.todayOffline)
                .append(" · 报错 ").append(r.summary.todayErrors)
                .append("（致命 ").append(r.summary.todayFatal)
                .append(" · 测试观测 ").append(r.summary.todayObserved).append("）")
                .append(" ｜ 累计聚合事故 ").append(r.summary.totalIncidents)
                .append(" · 疑似静默下线 ").append(r.summary.totalSuspectedOffline)
                .append(" · 人工标注 ").append(r.summary.totalAnnotated).append('\n');
        sb.append("单次在线时长：当前 ").append(fmtDuration(r.summary.currentOnlineMs))
                .append(" · 中位 ").append(fmtDuration(r.summary.medianOnlineMs))
                .append(" · 最长 ").append(fmtDuration(r.summary.maxOnlineMs)).append('\n');
        sb.append("静默四象限：正常 ").append(r.summary.silenceNoneCount)
                .append(" · 有入站零出站 ").append(r.summary.silentNoReplyCount)
                .append(" · 疑似入站停滞 ").append(r.summary.inboundStallCount)
                .append(" · 安静空闲 ").append(r.summary.quietIdleCount).append('\n');
        sb.append("归属三分类：外部平台/网络 ").append(intVal(r.summary.byAttribution, ATTR_EXTERNAL))
                .append(" · 自家程序/保活 ").append(intVal(r.summary.byAttribution, ATTR_INTERNAL))
                .append(" · 人工操作 ").append(intVal(r.summary.byAttribution, ATTR_MANUAL))
                .append(" · 待定观测 ").append(intVal(r.summary.byAttribution, ATTR_UNKNOWN)).append('\n');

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
                    sb.append(" · 5m伴随疑似掉线 ").append(cs.followupSuspectedOffline).append('/').append(cs.followupChecked);
                }
                int annTotal = cs.markedTrueOffline + cs.markedSilent + cs.markedFalseAlarm + cs.markedManual;
                if (annTotal > 0) {
                    sb.append(" · 人工校准[真下线=").append(cs.markedTrueOffline)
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
                if (it.annotation != null) {
                    sb.append(" · 人工标注=").append(annotationLabelZh(it.annotation.label));
                    if (!it.annotation.note.isEmpty()) sb.append("「").append(it.annotation.note).append("」");
                }
                sb.append('\n');
                if (!it.summaryDetail.isEmpty()) sb.append("     详情：").append(cut(it.summaryDetail, 160)).append('\n');
                if (!it.followupSummary.isEmpty()) sb.append("     伴随：").append(cut(it.followupSummary, 160)).append('\n');
            }
        }
        return sb.toString();
    }

    /**
     * 将上游改造后的 /api/incidents/grouped JSON 格式化为双轨诊断包 [2d] 章节（Q7 拍板）。
     * 展示归一化语义码排行与 Top 30 未解决/critical 详单（含三层 cause 真因），不挤占底层事件配额。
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
                sb.append(strOf(c.get("chatKey"))).append('=').append(strOf(c.get("mode")));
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
                    .append(strOf(g.get("titleZh"))).append(" (")
                    .append(strOf(g.get("semanticCode"))).append(" · src=").append(strOf(g.get("source")))
                    .append(" · ×").append(longOf(g.get("totalHits"))).append(")\n");
            String msg = strOf(g.get("latestMessage"));
            if (!msg.isEmpty()) {
                sb.append("     最近真因/样本：").append(cut(msg, 180)).append('\n');
            }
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
        RawEvent ev = new RawEvent();
        ev.tsWall = longOf(m.get("tsWall"));
        ev.seq = longOf(m.get("seq"));
        ev.id = strOf(m.get("id"));
        ev.bootId = strOf(m.get("bootId"));
        ev.src = strOf(m.get("src"));
        ev.domain = strOf(m.get("domain"));
        ev.kind = strOf(m.get("kind"));
        ev.code = strOf(m.get("code"));
        ev.fp = strOf(m.get("fp"));
        ev.evidence = strOf(m.get("evidence"));
        ev.evidenceRef = strOf(m.get("evidenceRef"));
        ev.unknown = strOf(m.get("unknown"));
        ev.reasonClass = strOf(m.get("reasonClass"));
        ev.decision = strOf(m.get("decision"));
        ev.detail = strOf(m.get("detail"));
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
            ev.phase = strOf(snap.get("phase"));
            ev.msfStatus = strOf(snap.get("msfStatus"));
            ev.obsErrCode = strOf(snap.get("errCode"));
            ev.delta10003 = (int) longOf(snap.get("delta10003"));
            ev.deltaIn = (int) longOf(snap.get("deltaIn"));
            ev.deltaOutOk = (int) longOf(snap.get("deltaOutOk"));
            ev.suspectedSilentOffline = boolOf(snap.get("suspectedSilentOffline"));
            ev.onlineMsSnap = longOf(snap.get("onlineMs"));
        }
        return ev;
    }

    private static Annotation parseAnnotation(String line) {
        if (line == null) return null;
        String s = line.trim();
        if (s.length() < 2 || s.charAt(0) != '{') return null;
        try {
            Map<String, Object> m = BotConfigJson.asObject(BotConfigJson.parse(s));
            if (m == null) return null;
            Annotation a = new Annotation();
            a.incidentKey = strOf(m.get("incidentKey"));
            a.code = strOf(m.get("code"));
            a.label = strOf(m.get("label"));
            a.note = strOf(m.get("note"));
            a.at = longOf(m.get("at"));
            a.by = strOf(m.get("by"));
            return a;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String rawCodeKeyOf(RawEvent ev) {
        String tok = extractErrToken(ev);
        if (!tok.isEmpty() && ("MSF_SSO_ERR".equals(ev.code) || "SSO_ANOMALY_OBSERVED".equals(ev.code) || "OUTBOUND_FAIL".equals(ev.code))) {
            return ev.code + ":" + tok;
        }
        return ev.code;
    }

    private static String extractErrToken(RawEvent ev) {
        String src = !ev.obsErrCode.isEmpty() ? ev.obsErrCode
                : (!ev.ruleActual.isEmpty() ? ev.ruleActual : ev.detail);
        if (src == null) return "";
        if (src.contains("-10004")) return "-10004";
        if (src.contains("-10003")) return "-10003";
        if (src.contains("1006501")) return "1006501";
        if (src.contains("140022015")) return "140022015";
        if ("OUTBOUND_FAIL".equals(ev.code) && !ev.ruleActual.isEmpty() && ev.ruleActual.length() <= 16) {
            return ev.ruleActual;
        }
        return "";
    }

    /** 过滤读取高价值行（在字符串层先跳过高频噪音行，避免旧版 1.5MB 文件浪费 JSON 解析时间）。 */
    private static void readHighValueLinesFiltered(File f, List<String> out, int maxLines) {
        try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                if (line.length() < 10) continue;
                if (isFastNoiseLine(line)) continue;
                out.add(line);
                if (out.size() > maxLines) out.remove(0);
            }
        } catch (Throwable ignored) { }
    }

    private static boolean isFastNoiseLine(String line) {
        return line.contains("\"code\":\"INBOUND_BATCH\"")
                || line.contains("\"code\":\"INBOUND_MESSAGE\"")
                || line.contains("\"code\":\"INBOUND_PROCESSED\"")
                || line.contains("\"code\":\"OUTBOUND_ATTEMPT\"")
                || line.contains("\"code\":\"OUTBOUND_OK\"")
                || line.contains("\"code\":\"PROBE_OK\"")
                || line.contains("\"code\":\"EVENT_DROPPED_SAMPLE\"")
                || line.contains("\"code\":\"SELFCHECK_SAMPLE\"")
                || line.contains("\"code\":\"TRAFFIC_MINUTE\"");
    }

    private static void readLinesSafe(File f, List<String> out, int maxLines) {
        try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                if (line.trim().isEmpty()) continue;
                out.add(line);
                if (out.size() > maxLines) out.remove(0);
            }
        } catch (Throwable ignored) { }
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

    private static int intVal(Map<String, Integer> m, String k) {
        Integer v = m.get(k);
        return v == null ? 0 : v;
    }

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
