package com.whaleonebot;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.PrintWriter;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 前台服务：把 Debian rootfs 用 proot 跑起来。
 * 旧环境仅可原地使用；新实例使用独立、已验证的公共环境。
 */
public class ContainerService extends Service {

    public static final String ACTION_START = "com.whaleonebot.START";
    public static final String ACTION_STOP = "com.whaleonebot.STOP";
    public static final String ACTION_LOGIN = "com.whaleonebot.LOGIN";
    public static final String ACTION_REFRESH_QR = "com.whaleonebot.REFRESH_QR";
    /** 起真正的机器人（driver + 原生桥 + OneBot + agent）。与「登录」分开，登录只为拿二维码。 */
    public static final String ACTION_BOT = "com.whaleonebot.BOT";
    private static final String CHANNEL = "whale-container";
    private static final String ALERT_CHANNEL = "whale-qq-alert";
    private static final int ALERT_NOTIFY_ID = 2027;

    private static volatile boolean running = false;
    private static volatile Process proc = null;
    private static volatile long containerPid = -1;
    /** 容器里正在跑的登录进程（已合流至 container-bot.mjs，保留字段防旧调用崩）。 */
    private static volatile Process loginProc = null;
    /** 容器里正在跑的机器人进程（同上，必须持有）。 */
    private static volatile Process botProc = null;
    /**
     * 机器人启动锁（D290）：ACTION_BOT 分支以前完全无锁 —— 两个 intent 并发进来会各起一个
     * container-bot.mjs，后起的那个再被 purgeStale/看门狗 SIGKILL（rc=137）。这里串行化「检查 + spawn」。
     * ★ 只锁启动，不锁 waitFor：后者要阻塞整个进程生命周期，持锁会把后续重启一起挡住。
     */
    private static final Object BOT_START_LOCK = new Object();
    /** 网络切换监听与防抖（Wi-Fi ↔ 流量恢复后自动温和唤醒，绝不杀进程）。 */
    private android.net.ConnectivityManager.NetworkCallback netCallback = null;
    private volatile long lastNetWakeAt = 0L;
    private volatile String lastAlertSignature = "";
    private Thread alertWatcher;
    /** D290 P4：保活自检持续采样 + 心跳假死判定线程。 */
    private Thread selfCheckSampler;
    private volatile String lastSelfCheckSignature = "";
    private volatile long lastFreezeEventAt = 0L;
    private volatile boolean freezeLatch = false;
    /** 容器就绪后自动拉起机器人，只拉一次。 */
    private static volatile boolean autoBotStarted = false;
    /** 启动来源：{"user","watchdog"}。C1：只有"watchdog"才自动拉 QQ。 */
    static volatile String launchSource = "user";
    static final String EXTRA_LAUNCH_SOURCE = "launch_source";
    /** 用户明确要求停止（持久化到 SharedPreferences，防止系统杀后台后丢失用户意图）。 */
    private static volatile boolean botStopRequested = false;
    private static final String PREF_RUNTIME = "whale_runtime_prefs";
    private static final String KEY_BOT_STOP_REQUESTED = "bot_stop_requested";

    private static void setBotStopRequested(Context c, boolean stopped) {
        botStopRequested = stopped;
        if (c == null) return;
        try {
            c.getApplicationContext()
                    .getSharedPreferences(PREF_RUNTIME, MODE_PRIVATE)
                    .edit()
                    .putBoolean(KEY_BOT_STOP_REQUESTED, stopped)
                    .apply();
        } catch (Throwable ignored) {}
    }

    private static boolean loadBotStopRequested(Context c) {
        if (c == null) return botStopRequested;
        try {
            boolean saved = c.getApplicationContext()
                    .getSharedPreferences(PREF_RUNTIME, MODE_PRIVATE)
                    .getBoolean(KEY_BOT_STOP_REQUESTED, botStopRequested);
            botStopRequested = saved;
            return saved;
        } catch (Throwable ignored) {
            return botStopRequested;
        }
    }

    /** 自动安全销毁已移除账密登录的历史本地凭据目录（files/qq-vault）。 */
    private static void purgeLegacyPasswordVault(Context c) {
        if (c == null) return;
        try {
            File files = c.getFilesDir();
            if (files == null) return;
            File vault = new File(files, "qq-vault");
            if (!vault.exists()) return;
            File[] children = vault.listFiles();
            if (children != null) {
                for (File f : children) {
                    try {
                        if (f.isFile() && f.length() > 0 && f.length() < 65536) {
                            byte[] zeros = new byte[(int) f.length()];
                            java.nio.file.Files.write(f.toPath(), zeros);
                        }
                    } catch (Throwable ignored) {}
                    try { f.delete(); } catch (Throwable ignored) {}
                }
            }
            vault.delete();
            android.util.Log.i("WhaleLog", "LEGACY_PASSWORD_VAULT_PURGED");
        } catch (Throwable ignored) {}
    }
    /** 用户在容器未启动时显式点了「打开 QQ」，容器就绪后必须一次性拉起 QQ（不受自愈总开关关闭吞掉）。 */
    private static volatile boolean pendingUserStartQq = false;
    /** 自动重启计数（防止无限重启打转）。 */
    private static volatile int botRestarts = 0;
    /** 连续 10 秒内非 0 秒退次数（防止早崩循环耗光配额或死循环）。 */
    private static volatile int consecutiveEarlyExits = 0;
    /** 最近一次自动重启的时刻，用于「隔久了就归零」的时间窗口。 */
    private static volatile long lastBotRestartAt = 0;
    /** 出码兜底守护线程是否在跑（用户连点「刷新二维码」时不重复起线程）。 */
    private static volatile boolean qrRetryRunning = false;
    private static PrintWriter logw = null;
    /** 日志文件（每次追加都重开，避免持有已关闭的 writer 导致整段日志悄悄丢失）。 */
    private static volatile File logFile = null;
    private PowerManager.WakeLock wakeLock = null;
    private WifiManager.WifiLock wifiLock = null;
    private Thread worker;
    private HttpStatusServer http;

    public static boolean isRunning() { return running; }
    public static long containerPid() { return containerPid; }

    public static void start(Context c) { start(c, "user"); }

    /**
     * [layer: shell-android] 带**启动来源**的启动。2026-11-29 裁定（C1）：来源决定是否自动拉 QQ。
     *
     * <p>用户原话：「被人打开的不用拉QQ，被闹钟打开的要拉」。
     * <ul>
     *   <li>{@code "watchdog"}：系统闹钟把我们拉回来（说明是被后台杀掉的）⇒ 自动恢复 QQ；</li>
     *   <li>其它（{@code "user"}）：人主动打开 App ⇒ 只起容器与 Agent，QQ 等用户自己点。</li>
     * </ul>
     * 这样避免「人只是来看一眼」也被算成一次自动重登。
     */
    public static void start(Context c, String source) {
        launchSource = source == null ? "user" : source;
        Intent i = new Intent(c, ContainerService.class)
                .setAction(ACTION_START)
                .putExtra(EXTRA_LAUNCH_SOURCE, launchSource);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }

    public static void stop(Context c) {
        c.startService(new Intent(c, ContainerService.class).setAction(ACTION_STOP));
    }

    /** 按需向单进程 container-bot.mjs 下发一次受控指令（优先毫秒级回环控制口，不可达回退原子写 cmd.json，绝不印密码）。 */
    public static boolean sendBotCommand(Context c, org.json.JSONObject cmd) {
        if (c == null || cmd == null) return false;
        try {
            File files = new File("/data/data/" + c.getPackageName() + "/files");
            if (!files.isDirectory()) files = c.getFilesDir();
            final File qq = new File(files, "rootfs/opt/whale/qq-state");
            if (!qq.isDirectory()) qq.mkdirs();
            final String payload = cmd.toString();
            final File ctlFile = new File(qq, ".ctl.json");
            if (ctlFile.isFile() && ctlFile.length() > 0 && ctlFile.length() < 4096) {
                boolean onMain = android.os.Looper.myLooper() == android.os.Looper.getMainLooper();
                if (onMain) {
                    Thread t = new Thread(() -> {
                        if (!postLocalControl(ctlFile, payload)) {
                            writeCmdJsonFallback(qq, payload);
                        }
                    }, "whale-ctl-cmd");
                    t.setDaemon(true);
                    t.start();
                    return true;
                }
                if (postLocalControl(ctlFile, payload)) {
                    return true;
                }
            }
            return writeCmdJsonFallback(qq, payload);
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean postLocalControl(File ctlFile, String payload) {
        java.net.HttpURLConnection conn = null;
        try {
            byte[] raw = java.nio.file.Files.readAllBytes(ctlFile.toPath());
            org.json.JSONObject ctl = new org.json.JSONObject(new String(raw, java.nio.charset.StandardCharsets.UTF_8));
            int port = ctl.optInt("port", 0);
            String token = ctl.optString("token", "");
            if (port <= 0 || port > 65535 || token.isEmpty()) return false;
            java.net.URL url = new java.net.URL("http://127.0.0.1:" + port + "/cmd");
            conn = (java.net.HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(800);
            conn.setReadTimeout(4000);
            conn.setDoOutput(true);
            byte[] body = payload.getBytes(java.nio.charset.StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(body.length);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Authorization", "Bearer " + token);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body);
            }
            return conn.getResponseCode() == 200;
        } catch (Throwable ignored) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static boolean writeCmdJsonFallback(File qq, String payload) {
        try {
            File tmp = new File(qq, "cmd.json.next");
            File dst = new File(qq, "cmd.json");
            byte[] bytes = payload.getBytes(java.nio.charset.StandardCharsets.UTF_8);
            try (FileOutputStream os = new FileOutputStream(tmp)) {
                os.write(bytes);
                os.getFD().sync();
            }
            tmp.setReadable(false, false);
            tmp.setReadable(true, true);
            tmp.setWritable(false, false);
            tmp.setWritable(true, true);
            if (!tmp.renameTo(dst)) {
                dst.delete();
                if (!tmp.renameTo(dst)) { tmp.delete(); return false; }
            }
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    /** 读取本机最新 bot.json 原文（供统一状态真源 QqAuthState 解析）。 */
    public static String readBotStateJson(File files) {
        if (files == null) return "";
        File f = new File(files, "rootfs/opt/whale/qq-state/bot.json");
        if (!f.isFile() || f.length() <= 0 || f.length() > 262144) return "";
        try {
            return new String(java.nio.file.Files.readAllBytes(f.toPath()), java.nio.charset.StandardCharsets.UTF_8);
        } catch (Throwable ignored) {
            return "";
        }
    }

    /**
     * bot.json 距今多少毫秒；文件不存在返回 -1（= 不知道）。
     * ★ 2026-11-30 用途：机器人进程死后 `bot.json` 会**冻结在最后一刻**，
     *   界面照着它读就会把尸体当活人。凡是要回答"现在在线吗"，都必须先看这个年龄。
     */
    public static long botStateAgeMs(File files) {
        if (files == null) return -1L;
        File f = new File(files, "rootfs/opt/whale/qq-state/bot.json");
        if (!f.isFile()) return -1L;
        long m = f.lastModified();
        if (m <= 0L) return -1L;
        return Math.max(0L, System.currentTimeMillis() - m);
    }

    /** 读取本机最新一次性 qr.url（68 字节，用于一键拉起手机 QQ 或远程同步；绝不打日志）。 */
    public static String readQrUrl(File files) {
        if (files == null) return "";
        File f = new File(files, "rootfs/opt/whale/qq-state/qr.url");
        if (!f.isFile() || f.length() <= 0 || f.length() > 1024) return "";
        try {
            String s = new String(java.nio.file.Files.readAllBytes(f.toPath()), java.nio.charset.StandardCharsets.UTF_8).trim();
            return com.whaleonebot.ui.QqAuthState.isSafeHttpsTencentUrl(s) ? s : "";
        } catch (Throwable ignored) {
            return "";
        }
    }

    // ======================= D290 健康镜像（只读，契约 §4 / §7） =======================
    //
    // 职责边界：本段（镜像读取）**只读，一字不写**。
    //   ★ 但 App 自己看到的事（心跳假死、保活自检、阈值变更）必须由 App 自己记 ——
    //     那些走 HealthEventWriter 写到**另一个文件** android-events-*.jsonl，与本段的只读语义不冲突。
    //  1) bot.json 的 health 段由 QqAuthState.parseBotJson 统一解析（同一份语义，避免两套默认值）。
    //  2) events-*.jsonl 用 RandomAccessFile **按字节偏移增量读**：记住上次读到哪，只读新增部分，
    //     单次最多 32KB、最多推进 4 轮 —— 绝不把整个文件读进内存（用户明确「不设容量上限」，文件会无限长）。
    //  3) 行可能被截断（writer 正在 append）：只吃到**最后一个换行**为止，剩下的半行留到下次再读。

    /** 保留最近多少条事件（契约 §7 建议 N=200）。 */
    private static final int HEALTH_EVENTS_KEEP = 200;
    /** 单次读取的字节上限。 */
    private static final long HEALTH_READ_CHUNK = 32768L;
    /** 单次调用最多推进几轮（积压时也不让 UI 线程卡太久）。 */
    private static final int HEALTH_READ_ROUNDS = 4;
    /** 最多同时保留几份文件游标（按天分文件，跨天自动切桶）。 */
    private static final int HEALTH_TAIL_BUCKETS = 4;
    private static final java.util.LinkedHashMap<String, HealthTail> HEALTH_TAILS = new java.util.LinkedHashMap<>();
    private static final Object HEALTH_TAIL_LOCK = new Object();

    /** 一条健康事件（契约 §2 的字段子集；只用于展示，不含任何判定逻辑）。 */
    public static final class HealthEvent {
        public final long tsWall;
        public final long seq;
        public final String code;
        public final String fp;
        public final String kind;
        public final String evidence;
        public final String evidenceRef;
        public final String unknown;
        public final String reasonClass;
        public final String decision;
        public final String ruleId;
        public final long threshold;
        public final long actual;
        public final String bootId;
        public final String detail;

        HealthEvent(long tsWall, long seq, String code, String fp, String kind,
                    String evidence, String evidenceRef, String unknown, String reasonClass,
                    String decision, String ruleId, long threshold, long actual,
                    String bootId, String detail) {
            this.tsWall = tsWall;
            this.seq = seq;
            this.code = nz(code);
            this.fp = nz(fp);
            this.kind = nz(kind);
            this.evidence = nz(evidence);
            this.evidenceRef = nz(evidenceRef);
            this.unknown = nz(unknown);
            this.reasonClass = nz(reasonClass);
            this.decision = nz(decision);
            this.ruleId = nz(ruleId);
            this.threshold = threshold;
            this.actual = actual;
            this.bootId = nz(bootId);
            this.detail = nz(detail);
        }

        /** 单行 JSON → 事件；任何畸形行返回 null（宁可不显示，也不猜）。 */
        static HealthEvent fromJson(String line) {
            if (line == null || line.isEmpty()) return null;
            try {                org.json.JSONObject o = new org.json.JSONObject(line);
                org.json.JSONObject rule = o.optJSONObject("rule");
                return new HealthEvent(
                        o.optLong("tsWall", 0L),
                        o.optLong("seq", 0L),
                        s(o, "code"),
                        s(o, "fp"),
                        s(o, "kind"),
                        s(o, "evidence"),
                        s(o, "evidenceRef"),
                        s(o, "unknown"),
                        s(o, "reasonClass"),
                        s(o, "decision"),
                        rule == null ? "" : s(rule, "id"),
                        rule == null ? 0L : rule.optLong("threshold", 0L),
                        rule == null ? 0L : rule.optLong("actual", 0L),
                        s(o, "bootId"),
                        s(o, "detail"));
            } catch (Throwable ignored) {
                return null;
            }
        }

        /**
         * 取字符串字段并过滤 JSON null。★ 真机实测：{@code optString(k,"")} 遇到 JSON {@code null}
         * 会返回字符串 "null"，界面上就出现「决定 null」这种鬼话。宁可空，也不要这种噪音。
         */
        private static String s(org.json.JSONObject o, String key) {
            String v = o.optString(key, "");
            return "null".equals(v) ? "" : v;
        }
    }

    /** 一次读取得到的健康镜像（不可变快照）。 */
    public static final class HealthMirror {
        public final com.whaleonebot.ui.QqAuthState auth;
        /** 事件列表，**最新在前**。 */
        public final java.util.List<HealthEvent> events;
        public final String eventsFile;
        public final long readOffset;
        public final long fileBytes;
        public final long readAt;
        /** 读不到/降级原因（空串表示一切正常）。绝不拿它冒充「原因」，它只解释「哪里没读到」。 */
        public final String note;

        HealthMirror(com.whaleonebot.ui.QqAuthState auth, java.util.List<HealthEvent> events,
                     String eventsFile, long readOffset, long fileBytes, long readAt, String note) {
            this.auth = auth == null ? com.whaleonebot.ui.QqAuthState.empty() : auth;
            this.events = events == null ? java.util.Collections.<HealthEvent>emptyList() : events;
            this.eventsFile = nz(eventsFile);
            this.readOffset = readOffset;
            this.fileBytes = fileBytes;
            this.readAt = readAt;
            this.note = nz(note);
        }

        public static HealthMirror empty(String note) {
            return new HealthMirror(com.whaleonebot.ui.QqAuthState.empty(),
                    java.util.Collections.<HealthEvent>emptyList(), "", 0L, 0L,
                    System.currentTimeMillis(), note);
        }
    }

    /**
     * 读取一份健康镜像：bot.json 的 health 段（经 QqAuthState）+ 当日 events-*.jsonl 的增量尾部。
     * 纯只读，任何异常都降级成 note，不抛。
     */
    public static HealthMirror readHealthMirror(File files) {
        final long now = System.currentTimeMillis();
        if (files == null) return HealthMirror.empty("files 目录为空");
        com.whaleonebot.ui.QqAuthState auth =
                com.whaleonebot.ui.QqAuthState.parseBotJson(readBotStateJson(files), botStateAgeMs(files));
        File healthDir = new File(files, "rootfs/opt/whale/qq-state/health");
        File target = pickEventsFile(healthDir);
        File androidTarget = pickAndroidEventsFile(healthDir);
        if (target == null && androidTarget == null) {
            return new HealthMirror(auth, java.util.Collections.<HealthEvent>emptyList(), "", 0L, 0L, now,
                    "还没有 events-*.jsonl / android-events-*.jsonl（writer 未启动，或当日确实没有事件）");
        }
        synchronized (HEALTH_TAIL_LOCK) {
            // 容器侧事件（events-*）与 App 侧事件（android-events-*）各自一个增量游标，读完后按时间合并。
            java.util.List<HealthEvent> merged = new java.util.ArrayList<>();
            String label = "";
            long off = 0L;
            long bytes = 0L;
            StringBuilder notes = new StringBuilder();
            if (target != null) {
                HealthTail t = tailFor(target);
                t.readNew(target);
                merged.addAll(t.events);
                label = target.getName();
                off = t.offset;
                bytes = t.fileBytes;
                if (!t.note.isEmpty()) notes.append(t.note);
            }
            if (androidTarget != null) {
                HealthTail a = tailFor(androidTarget);
                a.readNew(androidTarget);
                merged.addAll(a.events);
                label = label.isEmpty() ? androidTarget.getName() : (label + " + " + androidTarget.getName());
                bytes += a.fileBytes;
                if (!a.note.isEmpty()) notes.append(notes.length() > 0 ? "；" : "").append(a.note);
            }
            java.util.Collections.sort(merged, new java.util.Comparator<HealthEvent>() {
                @Override public int compare(HealthEvent x, HealthEvent y) {
                    if (x.tsWall != y.tsWall) return x.tsWall > y.tsWall ? -1 : 1;
                    if (x.seq != y.seq) return x.seq > y.seq ? -1 : 1;
                    return 0;
                }
            });
            if (merged.size() > HEALTH_EVENTS_KEEP) {
                merged = new java.util.ArrayList<>(merged.subList(0, HEALTH_EVENTS_KEEP));
            }
            return new HealthMirror(auth, merged, label, off, bytes, now, notes.toString());
        }
    }

    /** 复用/新建某个事件文件的增量游标（容器侧与 App 侧各一个）。 */
    private static HealthTail tailFor(File f) {
        String key = f.getAbsolutePath();
        HealthTail tail = HEALTH_TAILS.get(key);
        if (tail == null) {
            tail = new HealthTail();
            HEALTH_TAILS.put(key, tail);
            pruneTails();
        }
        return tail;
    }

    /** App 侧事件文件：android-events-YYYYMMDD.jsonl（刻意不以 events- 开头，避免干扰容器侧选择）。 */
    private static File pickAndroidEventsFile(File healthDir) {
        File best = null;
        long bestMs = Long.MIN_VALUE;
        File[] list = healthDir == null ? null : healthDir.listFiles();
        if (list == null) return null;
        for (File f : list) {
            if (f == null || !f.isFile()) continue;
            String n = f.getName();
            if (!n.startsWith("android-events-") || !n.endsWith(".jsonl")) continue;
            long ms = f.lastModified();
            if (ms >= bestMs) { bestMs = ms; best = f; }
        }
        return best;
    }

    /** 选出当日事件文件：health/ 下 events-*.jsonl 里 mtime 最新的那个（跨天自动换文件）。 */
    private static File pickEventsFile(File healthDir) {
        File best = null;
        long bestMs = Long.MIN_VALUE;
        File[] list = healthDir == null ? null : healthDir.listFiles();
        if (list == null) return null;
        for (File f : list) {
            if (f == null || !f.isFile()) continue;
            String n = f.getName();
            if (!n.startsWith("events-") || !n.endsWith(".jsonl")) continue;
            long ms = f.lastModified();
            if (ms >= bestMs) { bestMs = ms; best = f; }
        }
        return best;
    }

    private static void pruneTails() {
        while (HEALTH_TAILS.size() > HEALTH_TAIL_BUCKETS) {
            java.util.Iterator<String> it = HEALTH_TAILS.keySet().iterator();
            if (!it.hasNext()) break;
            it.next();
            it.remove();
        }
    }

    /** 一个事件文件的尾部游标 + 最近 N 条环形缓冲。 */
    private static final class HealthTail {
        /** 已消费到的字节偏移；-1 表示还没有游标（首次只读文件尾部窗口）。 */
        long offset = -1L;
        long fileBytes = 0L;
        String note = "";
        final java.util.ArrayDeque<HealthEvent> events = new java.util.ArrayDeque<>();

        void readNew(File f) {
            long len;
            try {
                len = f.length();
            } catch (Throwable t) {
                note = "读 events 长度失败: " + t;
                return;
            }
            fileBytes = len;
            if (offset < 0L) {
                // 首次：只读文件尾部一个窗口（事件文件不设上限，从头读等于把历史全拉一遍）。
                long from = Math.max(0L, len - HEALTH_READ_CHUNK);
                offset = from;
                readWindow(f, from, len, from > 0L);
                return;
            }
            if (len < offset) {
                // 文件被清空/重建（writer 重启或手工清理）：重置游标，不假装这段历史还在。
                events.clear();
                offset = 0L;
                note = "events 文件变短，已重置游标";
            }
            for (int round = 0; round < HEALTH_READ_ROUNDS; round++) {
                long from = offset;
                if (from >= len) break;
                readWindow(f, from, len, false);
                if (offset <= from) break;   // 没有完整行可推进，等下次
            }
        }

        private void readWindow(File f, long from, long len, boolean skipPartialFirstLine) {
            int want = (int) Math.min(HEALTH_READ_CHUNK, len - from);
            if (want <= 0) return;
            byte[] buf = new byte[want];
            int n;
            try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r")) {
                raf.seek(from);
                n = raf.read(buf);
            } catch (Throwable t) {
                note = "读 events 失败: " + t;
                return;
            }
            if (n <= 0) return;
            int start = 0;
            if (skipPartialFirstLine) {
                int nl = indexOfNl(buf, 0, n);
                if (nl < 0) { offset = from + n; return; }
                start = nl + 1;
            }
            int lastNl = lastIndexOfNl(buf, 0, n);
            if (lastNl < start) {
                // 通篇没有完整行（只有半行）：**不动游标**，等写入方把换行补上再来，
                // 否则会把截断的 JSON 当事件解析（那才是真正的编造来源）。
                if (skipPartialFirstLine) offset = from + n;
                return;
            }
            parseLines(buf, start, lastNl);
            offset = from + lastNl + 1;
        }

        /** 解析 [start, lastNl) 之间的完整行（lastNl 指向最后一个 '\n'，不含它）。 */
        private void parseLines(byte[] buf, int start, int lastNl) {
            if (lastNl <= start) return;
            String block = new String(buf, start, lastNl - start, java.nio.charset.StandardCharsets.UTF_8);
            int i = 0;
            while (i < block.length()) {
                int nl = block.indexOf('\n', i);
                String line = nl < 0 ? block.substring(i) : block.substring(i, nl);
                i = nl < 0 ? block.length() : nl + 1;
                line = line.trim();
                if (line.isEmpty()) continue;
                HealthEvent ev = HealthEvent.fromJson(line);
                if (ev == null) continue;
                events.addLast(ev);
                while (events.size() > HEALTH_EVENTS_KEEP) events.removeFirst();
            }
        }

        private static int indexOfNl(byte[] b, int from, int to) {
            for (int i = from; i < to; i++) if (b[i] == '\n') return i;
            return -1;
        }

        private static int lastIndexOfNl(byte[] b, int from, int to) {
            for (int i = to - 1; i >= from; i--) if (b[i] == '\n') return i;
            return -1;
        }
    }

    private static String nz(String s) { return s == null ? "" : s; }

    /** 弹出高优先级系统通知（本地或远端设备掉线共用，点通知直达对应平台/QQ 上线页）。 */
    public static void postOfflineNotification(Context ctx, String title, String message, String peerId) {
        postPlatformAlertNotification(ctx, "qq", title, message, peerId);
    }

    /** 三平台（QQ / B 站 / 抖音）统一高优先级离线/过期告警通知。 */
    public static void postPlatformAlertNotification(Context ctx, String platform, String title, String message, String peerId) {
        if (ctx == null) return;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel ch = new NotificationChannel(
                        ALERT_CHANNEL, "多平台离线与安全提醒", NotificationManager.IMPORTANCE_HIGH);
                ch.setDescription("QQ、B 站或抖音机器人掉线、Cookie 过期或需要安全验证时立即提醒");
                nm.createNotificationChannel(ch);
            }
            Intent open = new Intent(ctx, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            String plat = (platform == null || platform.isEmpty()) ? "qq" : platform;
            open.putExtra("open_qq_login", "qq".equals(plat));
            open.putExtra("open_platform_health", !"qq".equals(plat));
            open.putExtra("open_platform", plat);
            if (peerId != null && !peerId.isEmpty()) open.putExtra("open_remote_peer", peerId);
            int reqCode = 2027 + Math.abs(plat.hashCode() % 50) + (peerId == null ? 0 : Math.abs(peerId.hashCode() % 50));
            int flags = android.app.PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) flags |= android.app.PendingIntent.FLAG_IMMUTABLE;
            android.app.PendingIntent pi = android.app.PendingIntent.getActivity(ctx, reqCode, open, flags);
            Notification.Builder b = (Build.VERSION.SDK_INT >= 26)
                    ? new Notification.Builder(ctx, ALERT_CHANNEL)
                    : new Notification.Builder(ctx).setPriority(Notification.PRIORITY_HIGH);
            Notification n = b.setContentTitle(title == null ? "机器人账号需要重新上线" : title)
                    .setContentText(message == null ? "点击查看原因并一键恢复在线" : message)
                    .setStyle(new Notification.BigTextStyle().bigText(message == null ? "" : message))
                    .setSmallIcon(android.R.drawable.stat_sys_warning)
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .build();
            nm.notify(ALERT_NOTIFY_ID + Math.abs((plat + "|" + (peerId == null ? "" : peerId)).hashCode() % 200), n);
        } catch (Throwable ignored) {}
    }

    /** 在容器里按需请求 1 张二维码（单进程合流：不再另起 container-login.mjs 抢 login.db）。 */
    public static void startLogin(Context c) {
        Intent i = new Intent(c, ContainerService.class).setAction(ACTION_LOGIN);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }

    /** 让登录进程换一张新二维码。 */
    public static void refreshQr(Context c) {
        c.startService(new Intent(c, ContainerService.class).setAction(ACTION_REFRESH_QR));
    }

    /** 起机器人（幂等：已在跑就什么也不做）。 */
    public static void startBot(Context c) {
        Intent i = new Intent(c, ContainerService.class).setAction(ACTION_BOT);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }

    public static Runnable enrollBiliAccount(Context c,String bot,String slot,boolean fresh){return BiliProtocolControl.enroll(c,bot,slot,fresh);}
    public static void startBiliProtocol(Context c,String bot,String binding,String peer){BiliProtocolControl.start(c,bot,binding,peer);}
    public static void restartBiliProtocol(Context c,String bot,String binding,String peer){BiliProtocolControl.restart(c,bot,binding,peer);}
    public static void stopBiliProtocol(String bot,String binding){BiliProtocolControl.stop(bot,binding);}
    public static org.json.JSONObject biliProtocolStatus(String bot,String binding){return BiliProtocolControl.status(bot,binding);}
    public static boolean hasBiliSession(Context c,String bot,String binding){return BiliProtocolControl.hasSaved(c,bot,binding);}
    public static boolean forgetBiliSession(Context c,String bot,String binding){return BiliProtocolControl.forget(c,bot,binding);}
    public static void reauthorizeBiliProtocol(Context c,String bot,String binding,String peer){BiliProtocolControl.reauthorize(c,bot,binding,peer);}
    public static String biliAuthorizationLink(String bot,String binding){return BiliProtocolControl.authorizationLink(bot,binding);}
    public static String biliBlackboxLog(int lines){return BiliProtocolControl.blackboxLog(lines);}
    public static org.json.JSONObject importBiliCookie(Context c,String bot,String binding,String expectedUid,boolean newSlot,String rawCookie,String acTimeValue){return BiliProtocolControl.importManualSession(c,bot,binding,expectedUid,newSlot,rawCookie,acTimeValue);}
    public static void setBindingToken(Context c,String bot,String binding,String token){ BindingControl.token(c,bot,binding,token); }
    public static void startBoundBot(Context c,String bot){SavedBindingStartup.onStart(c,bot); queueBoundBot(c,bot);}
    static void queueBoundBot(Context c,String bot){
        if(InstalledRuntimeHost.core(c.getFilesDir(),bot)!=null){dispatchBoundStart(c,bot,InstalledRuntimeHost.request(c.getFilesDir(),bot,true));return;}
        dispatchBoundStart(c,bot,BindingControl.queue(bot));
    }
    static void onProtocolVerified(Context c,String bot,String binding){if(InstalledRuntimeHost.core(c.getFilesDir(),bot)!=null){dispatchBoundStart(c,bot,InstalledRuntimeHost.request(c.getFilesDir(),bot,false),"bilibili",binding);return;}dispatchBoundStart(c,bot,BindingControl.verifiedTicket(c,bot,binding));}
    private static void dispatchBoundStart(Context c,String bot,String ticket){dispatchBoundStart(c,bot,ticket,null,null);}
    private static void dispatchBoundStart(Context c,String bot,String ticket,String platform,String slot){
        if(ticket==null)return;
        Intent i=new Intent(c,ContainerService.class).setAction("com.whaleonebot.BOUND").putExtra("bot",bot).putExtra("ticket",ticket).putExtra("platform",platform).putExtra("slot",slot);
        if(Build.VERSION.SDK_INT>=26)c.startForegroundService(i);else c.startService(i);
    }
    public static void stopBoundBot(String bot){ InstalledRuntimeHost.stop(bot);BindingControl.stop(bot); }
    public static void startInstalledPlatform(Context c,String bot,String platform)throws Exception {
        File files=c.getFilesDir();String ticket=InstalledRuntimeHost.requestPlatform(files,bot,platform);if(ticket==null)throw new IllegalStateException("platform unavailable");
        if("bilibili".equals(platform)){org.json.JSONArray rows=BindingControl.find(BindingControl.bots(files),bot).getJSONArray("bindings");for(int i=0;i<rows.length();i++){org.json.JSONObject row=rows.getJSONObject(i);if(row.optBoolean("enabled",true)&&BiliProtocolControl.owned(row)&&BiliProtocolControl.hasSaved(c,bot,row.getString("id")))BiliProtocolControl.start(c,bot,row.getString("id"),row.optString("peerId"));}}
        dispatchBoundStart(c,bot,ticket,platform,null);
    }
    /** Caller has durably disabled this managed robot's platform. Leave vault and other platforms alone. */
    public static void stopInstalledPlatform(Context c,String bot,String platform)throws Exception {
        if(InstalledRuntimeHost.core(c.getFilesDir(),bot)==null)throw new IllegalStateException("not managed");
        org.json.JSONObject b=BindingControl.find(BindingControl.bots(c.getFilesDir()),bot);
        org.json.JSONArray slots=b.getJSONArray("bindings");java.util.List<String> ids=new java.util.ArrayList<>();
        for(int i=0;i<slots.length();i++){org.json.JSONObject row=slots.getJSONObject(i);if(platform.equals(row.optString("platform"))){if(row.optBoolean("enabled",true))throw new IllegalStateException("still enabled");ids.add(row.getString("id"));}}
        if(ids.isEmpty())throw new IllegalStateException("missing platform");
        if("bilibili".equals(platform))BiliProtocolControl.stopBotAccounts(bot);
        for(String id:ids)InstalledRuntimeHost.stopBinding(bot,id);
    }
    public static void stopInstalledBinding(String bot,String binding){InstalledRuntimeHost.stopBinding(bot,binding);}
    public static java.io.Closeable pauseForMaintenance(Context c,String bot)throws java.io.IOException{return InstalledRuntimeHost.pause(c,bot);}
    public static org.json.JSONObject bindingStatus(Context c,String bot){return InstalledRuntimeHost.core(c.getFilesDir(),bot)!=null?InstalledRuntimeHost.status(c,bot):BindingControl.status(c,bot); }

    /** [layer: shell-android] 供远程宿主定位受管核心的实例 config.json（与 MainActivity.botConfigFile 同源）。 */
    public static File managedConfigFile(File files, String botId) {
        String core = InstalledRuntimeHost.core(files, botId);
        return core == null ? null : new File(InstalledRuntimeHost.data(files, core), "config.json");
    }

    public static boolean botRunning() { return botProc != null && botProc.isAlive(); }

    /**
     * 用户是否主动点过「关闭 QQ」而尚未重新「打开 QQ」。
     * 关掉期间：8 秒自动重启、容器就绪自动拉起、闹钟拉活**全部不生效**（否则关了又自己回来）。
     */
    public static boolean isQqStoppedByUser() { return botStopRequested; }

    /** [layer: shell-android] 真实活体探针结果（替代陈旧内存态，解决「运行端在跑但 UI 显示已停止」）。 */
    public static final class LiveRuntimeProbe {
        public final boolean agentAlive;
        public final boolean onebotAlive;
        public final int onebotPort;
        public final int agentPid;
        public final String phase;
        public final String uin;

        LiveRuntimeProbe(boolean agentAlive, boolean onebotAlive, int onebotPort, int agentPid, String phase, String uin) {
            this.agentAlive = agentAlive;
            this.onebotAlive = onebotAlive;
            this.onebotPort = onebotPort;
            this.agentPid = agentPid;
            this.phase = phase == null ? "" : phase;
            this.uin = uin == null ? "" : uin;
        }
    }

    private static volatile LiveRuntimeProbe cachedLiveProbe;
    private static volatile long cachedLiveProbeAt = 0L;

    /**
     * 活体探针（800ms 缓存，零阻塞）：核对 bot.json 阶段、/proc/<agent.pid> 存活与 13800/onebot 端口 LISTEN。
     */
    public static LiveRuntimeProbe probeLiveRuntime(File files) {
        long now = System.currentTimeMillis();
        LiveRuntimeProbe prev = cachedLiveProbe;
        if (prev != null && now - cachedLiveProbeAt < 800L) return prev;
        LiveRuntimeProbe fresh = computeLiveProbe(files, now);
        cachedLiveProbe = fresh;
        cachedLiveProbeAt = now;
        return fresh;
    }

    public static boolean botRunning(Context c) {
        if (botRunning()) return true;
        if (c == null) return false;
        LiveRuntimeProbe p = probeLiveRuntime(c.getFilesDir());
        return p.agentAlive || p.onebotAlive;
    }

    private static LiveRuntimeProbe computeLiveProbe(File files, long now) {
        if (files == null) return new LiveRuntimeProbe(false, false, 0, 0, "", "");
        File botJson = new File(files, "rootfs/opt/whale/qq-state/bot.json");
        if (!botJson.isFile() || botJson.length() <= 0 || botJson.length() > 262144) {
            return new LiveRuntimeProbe(false, false, 0, 0, "", "");
        }
        try {
            byte[] raw = java.nio.file.Files.readAllBytes(botJson.toPath());
            org.json.JSONObject obj = new org.json.JSONObject(new String(raw, java.nio.charset.StandardCharsets.UTF_8));
            String phase = obj.optString("phase", "");
            String uin = obj.optString("uin", "");
            org.json.JSONObject ob = obj.optJSONObject("onebot");
            int obPort = ob == null ? 0 : ob.optInt("port", 0);
            org.json.JSONObject ag = obj.optJSONObject("agent");
            int agentPid = ag == null ? 0 : ag.optInt("pid", 0);

            boolean freshFile = (now - botJson.lastModified()) < 90_000L;
            boolean pidAlive = agentPid > 1 && new File("/proc/" + agentPid).isDirectory();
            boolean portListening = obPort > 0 && isTcpPortListening(obPort);
            boolean botProcessAlive = botProc != null && botProc.isAlive();

            boolean onebotAlive = (obPort > 0) && (portListening || (freshFile && ("onebot-ready".equals(phase) || "agent-running".equals(phase))));
            boolean agentAlive = "agent-running".equals(phase) && (pidAlive || portListening || (freshFile && (running || botProcessAlive)));
            return new LiveRuntimeProbe(agentAlive, onebotAlive, obPort, agentPid, phase, uin);
        } catch (Throwable ignored) {
            return new LiveRuntimeProbe(false, false, 0, 0, "", "");
        }
    }

    private static boolean isTcpPortListening(int port) {
        if (port <= 0 || port > 65535) return false;
        // Android 10+ (API 29+) SELinux 硬禁止普通 App 访问 /proc/net/tcp*，连 canRead() 都会每秒刷两条 avc denied 且恒返 false
        if (Build.VERSION.SDK_INT >= 29) return false;
        String hex = String.format(Locale.US, "%04X", port);
        for (String path : new String[]{"/proc/net/tcp", "/proc/net/tcp6"}) {
            File f = new File(path);
            if (!f.canRead()) continue;
            try (BufferedReader br = new BufferedReader(new InputStreamReader(new java.io.FileInputStream(f)))) {
                String line = br.readLine(); // skip header
                while ((line = br.readLine()) != null) {
                    String[] cols = line.trim().split("\\s+");
                    if (cols.length < 4 || !"0A".equalsIgnoreCase(cols[3])) continue;
                    int colon = cols[1].lastIndexOf(':');
                    if (colon > 0 && hex.equalsIgnoreCase(cols[1].substring(colon + 1))) return true;
                }
            } catch (Throwable ignored) {
            }
        }
        return false;
    }

    /** 停掉机器人进程（不杀容器本身）。 */
    public static void stopBot() {
        stopBot(true, null);
    }

    /** 内部受控停机：仅当用户主动关闭 QQ 时置 botStopRequested=true；自愈/重启路径绝不置 true 避免自我锁死。 */
    private static void stopBot(boolean markUserStopped, Context c) {
        if (markUserStopped) setBotStopRequested(c, true);
        Process p = botProc;
        botProc = null;
        if (p != null) { try { p.destroy(); } catch (Throwable ignored) {} }
    }

    /** 级别 1 · 进程内热重连 QQ 会话（不断 Node/proot、零影响 B 站与 Agent）；若未跑则自动冷拉起。 */
    public static void hotReconnectQq(final Context c) {
        if (c == null) return;
        final Context app = c.getApplicationContext();
        new Thread(() -> {
            if (running && botRunning(app)) {
                try {
                    boolean sent = sendBotCommand(app, new org.json.JSONObject()
                            .put("action", "hot_reconnect")
                            .put("reason", "user_manual")
                            .put("at", System.currentTimeMillis()));
                    if (sent) return;
                } catch (Throwable ignored) {}
            }
            if (!running) start(app);
            else startBot(app);
        }, "whale-hot-reconn").start();
    }

    /**
     * ★ 2026-11-29 用户要求：把「重启 QQ」拆成**关闭 QQ** 与**打开 QQ** 两个独立动作。
     *
     * <p>关闭 QQ：只停机器人进程并置 `botStopRequested`，**不再被 8 秒自动重启 / 容器就绪自动拉起 /
     * 看门狗**拉回来（避免"关了又自己回来"）。不动容器、不动 B 站、不动 Agent 配置。
     */
    public static void stopQqOnly(final Context c) {
        if (c == null) return;
        final Context app = c.getApplicationContext();
        new Thread(() -> {
            pendingUserStartQq = false;
            setBotStopRequested(app, true);
            try {
                HealthEventWriter.write(app.getFilesDir(), "action", "USER_STOP_QQ",
                        null, null, "observed", "", "", "", "用户手动点击关闭 QQ（已抑制自动拉起）");
            } catch (Throwable ignored) {}
            stopBot(true, app);
            waitStaleClear(800L);
            android.util.Log.i("WhaleLog", "QQ_STOPPED_BY_USER（用户主动关闭；已抑制自动拉起）");
        }, "whale-stop-qq").start();
    }

    /**
     * ★ 2026-11-29 用户要求：**打开 QQ**。语义严格按用户口径：
     * <ul>
     *   <li>本地登录态还在 ⇒ 直接走**快速登录**（startBot 的既有快登路径）；</li>
     *   <li>登录态不在 ⇒ **不自动拉取二维码**，只把状态置为待人工登录，由用户自己点「获取二维码」。</li>
     * </ul>
     * 这样"打开 QQ"永远不会在用户不知情时产生一次扫码请求。
     */
    public static void startQqOnly(final Context c) {
        if (c == null) return;
        final Context app = c.getApplicationContext();
        new Thread(() -> {
            setBotStopRequested(app, false);
            try {
                HealthEventWriter.write(app.getFilesDir(), "action", "USER_START_QQ",
                        null, null, "observed", "", "", "", "用户手动点击打开 QQ");
            } catch (Throwable ignored) {}
            if (!running) {
                pendingUserStartQq = true;
                android.util.Log.i("WhaleLog", "QQ_START_BY_USER: 容器没在跑，先起容器（就绪后直接执行本次用户打开 QQ 请求）");
                start(app);
                return;
            }
            pendingUserStartQq = false;
            if (botRunning()) { android.util.Log.i("WhaleLog", "QQ_START_BY_USER: 已经在跑，忽略"); return; }
            android.util.Log.i("WhaleLog", "QQ_START_BY_USER: 启动 QQ（有快登票据则快登；没有则等用户手动获取二维码，不自动拉码）");
            startBot(app);
        }, "whale-start-qq").start();
    }

    /** 级别 2 · 仅重启当前 QQ 通道（关 QQ → 快速清残留 → 起 QQ），不影响同容器内的 B 站、其他受管核心与主容器。 */
    public static void restartQqOnly(final Context c) {
        if (c == null) return;
        final Context app = c.getApplicationContext();
        new Thread(new Runnable() {
            @Override
            public void run() {
                setBotStopRequested(app, false);
                stopBot(false, app);
                waitStaleClear(800L);
                if (!running) {
                    pendingUserStartQq = true;
                    start(app);
                } else {
                    startBot(app);
                }
            }
        }, "whale-restart-qq").start();
    }

    /** 级别 4 · 整容器全链路重启：关当前 QQ → 关容器 → 起容器 → 自动拉起当前 QQ（会短暂中断同容器内全部平台）。 */
    public static void restartFullContainer(final Context c) {
        if (c == null) return;
        final Context app = c.getApplicationContext();
        new Thread(new Runnable() {
            @Override
            public void run() {
                setBotStopRequested(app, false);
                pendingUserStartQq = true;
                stopBot(false, app);
                stop(app);
                try { Thread.sleep(1200L); } catch (InterruptedException ignored) {}
                start(app);
            }
        }, "whale-restart-all").start();
    }

    /** 诊断当前网络出口（Wi-Fi/蜂窝、精准区分 Tailscale 内网组网与全局代理 TUN），供状态页展示排查风控诱因。 */
    public static String networkDiagnosticSummary(Context c) {
        return com.whaleonebot.ui.NetworkRiskDetector.inspect(c).summary;
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        loadBotStopRequested(this);
        purgeLegacyPasswordVault(this);
        com.whaleonebot.net.MirrorPrefs.attach(this);
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(new NotificationChannel(CHANNEL, "WhaleOneBot 容器",
                    NotificationManager.IMPORTANCE_LOW));
        }
        try {
            startForeground(1, buildNotification());
        } catch (Throwable t) {
            android.util.Log.e("WhaleOneBot", "startForeground failed", t);
        }
        if (logFile != null) log("service onCreate");
        registerNetworkRecoveryCallback();
        startOfflineAlertWatcher();
        startSelfCheckSampler();
        DouyinSessionVerifier.ensureKeepAliveLoop(this);
        // [layer: shell-android] 原生远程被控宿主挂在 ContainerService（独立于 proot 容器生命周期，容器停机也能连）。
        try {
            com.whaleonebot.ui.RemoteHostDispatcher dispatcher = new com.whaleonebot.ui.RemoteHostDispatcher(this);
            com.whaleonebot.remote.RemoteControlManager.get(this).startServices(dispatcher, dispatcher);
        } catch (Throwable t) {
            android.util.Log.w("WhaleOneBot", "remote host bootstrap failed", t);
        }
        // Managed workers use their own endpoints; only the legacy container needs its HTTP server.
    }

    /** 构造前台通知（onCreate 与每个 start 命令都要用一次，满足 5 秒规则）。 */
    private Notification buildNotification() {
        Notification.Builder b = (Build.VERSION.SDK_INT >= 26)
                ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        return b.setContentTitle("WhaleOneBot")
                .setContentText("容器服务运行中")
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .build();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_START : intent.getAction();
        // ★ 每次 startForegroundService 之后系统都给 5 秒窗口要求 startForeground；
        //   onCreate 里已经调过一次，但如果服务实例还活着（onStartCommand 直接进来）就会漏掉，
        //   Android 14 会直接抛 ForegroundServiceDidNotStartInTimeException 把进程打死。
        if (Build.VERSION.SDK_INT >= 26) {
            try { startForeground(1, buildNotification()); } catch (Throwable ignored) {}
        }
        if (ACTION_STOP.equals(action)) {
            releaseKeepAliveLocks();
            stopContainer();
            stopSelf();
            return START_NOT_STICKY;
        }
        acquireKeepAliveLocks();
        if ("com.whaleonebot.BOUND".equals(action)) {
            String bot=intent.getStringExtra("bot");
            String ticket=intent.getStringExtra("ticket");new Thread(()->{if(InstalledRuntimeHost.core(getFilesDir(),bot)!=null)InstalledRuntimeHost.reconcile(this,bot,ticket,intent.getStringExtra("platform"),intent.getStringExtra("slot"));else if(intent.getStringExtra("platform")==null)BindingControl.launch(this,bot,ticket);},"bound-start").start();
            return START_NOT_STICKY;
        }
        // ★ 2026-11-24 真机事故（这是「扫码永远不出码」的真因）：
        //   这一行以前在「rootfs 里有 .whale-public-environment（内置环境）」或「legacy 未选中」时，
        //   把 LOGIN / REFRESH_QR / BOT **全部**挡掉，只写一行 Legacy QQ not selected。
        //   而内置环境这条路 QQ 客户端就装在同一个 rootfs 的 /opt/QQ —— 扫码登录跟「核心是不是受管」无关。
        //   现在只拦「起机器人」（那确实要走受管宿主），登录与出码一律放行。
        final boolean managedEnv = new File(svcFilesDir(), "rootfs/.whale-public-environment").isFile();
        if (ACTION_BOT.equals(action) && !managedEnv && !BindingControl.legacy(svcFilesDir(),false)) {
            logLine("BOT: 非 legacy 且非受管环境不走本地机器人（登录与出码不受影响）"); return START_STICKY;
        }
        if (http==null && (ACTION_START.equals(action)||ACTION_LOGIN.equals(action)||ACTION_BOT.equals(action)||ACTION_REFRESH_QR.equals(action))) {
            http=new HttpStatusServer(this);new Thread(http,"whale-http").start();
        }
        // [layer: environment] 凡是会让 QQ 起来/重连的动作，都先把设备身份伪造物准备好（幂等，已存在就跳过）。
        if (ACTION_START.equals(action)||ACTION_LOGIN.equals(action)||ACTION_BOT.equals(action)||ACTION_REFRESH_QR.equals(action)) {
            ensureDeviceIdentity();
        }
        if (ACTION_LOGIN.equals(action) || ACTION_REFRESH_QR.equals(action)) {
            // ★ 2026-11-27 架构彻底合一（Q5/Q8）：废弃并发 container-login.mjs 抢占 login.db！
            //   确保单进程 container-bot.mjs 运行，并通过 0600 原子命令 cmd.json 发送一次按需出码指令。
            final File files = svcFilesDir();
            File qq = new File(files, "rootfs/opt/whale/qq-state");
            qq.mkdirs();
            new File(qq, "qr.png").delete();
            new File(qq, "qr.url").delete();
            try {
                sendBotCommand(this, new org.json.JSONObject().put("action", "request_qr").put("at", System.currentTimeMillis()));
            } catch (Throwable ignored) {}
            if (!running && (worker == null || !worker.isAlive())) {
                worker = new Thread(this::boot, "whale-boot");
                worker.start();
            }
            if (!botRunning()) {
                startBot(this);
            }
            logLine("LOGIN(unified): dispatched one-shot request_qr to container-bot.mjs");
            // ★ 2026-11-29 出码兜底（298 轮现场事故的补丁，重贴）：
            //   02:42 现场 = 「request_qr 被当时那一代 consume 掉 → 那一代随即退出 → 新一代没有待办请求」
            //   ⇒ 界面永远等不到 qr.png。这里每 12 秒查一次产物，最多 3 次，仍没有就重发一次（幂等）。
            startQrRetryDaemon(qq);
            return START_STICKY;
        }
        if (ACTION_BOT.equals(action)) {
            final File files = svcFilesDir();
            new Thread(() -> {
                // ★ D290 启动锁：把「判断是否在跑 + purgeStale + spawn + 记句柄」整段串行化。
                //   以前这段完全无锁：两个 ACTION_BOT 并发进来会各起一个 container-bot.mjs，
                //   后起的那个再被 purgeStale / 看门狗 SIGKILL（rc=137 事故链的另一环）。
                Process np = null;
                synchronized (BOT_START_LOCK) {
                    // 保持改造前的赋值顺序（先清 stop 标志、再判是否在跑），只把整段搬进锁内。
                    botStopRequested = false;
                    Process p = botProc;
                    if (p != null && p.isAlive()) { logLine("BOT: already running"); return; }
                    try {
                        // 从 Android 侧精确清掉上一代的 bot / agent，仅在真有残留时最多轮询等待 600ms，消除固定 3s 空等。
                        int purged = purgeStale();
                        logLine("BOT: purged stale=" + purged);
                        if (purged > 0) {
                            waitStaleClear(600L);
                        }
                        final boolean isManagedEnv = new File(files, "rootfs/.whale-public-environment").isFile();
                        np = spawnInContainerTo(files,
                                "cd /opt/whale && WHALE_FAKE_HOSTNAME=" + fakeHostname(files)
                                + " WHALE_FAKE_MAC=" + fakeMac(files)
                                + " LD_PRELOAD=/opt/whale/native/libwhale-device.so:/usr/lib/aarch64-linux-gnu/libgnutls.so.30 "
                                + "exec node container-bot.mjs" + (isManagedEnv ? "" : " --with-agent"),
                                new File(files, "rootfs/opt/whale/qq-state/bot.log"));
                        botProc = np;
                    } catch (Throwable t) { logLine("BOT FAIL: " + t); return; }
                }
                // ★ 下面刻意不持锁：waitFor() 要阻塞整个进程生命周期，持锁会把之后每一次重启都挡在门口。
                try {
                    final long botSpawnAt = System.currentTimeMillis();
                    logLine("BOT: started");
                    int rc = np.waitFor();
                    final long lifetimeMs = System.currentTimeMillis() - botSpawnAt;
                    // ★ D290：只有句柄仍属于本代时才清空。以前是无条件 botProc = null ——
                    //   旧线程退出时会把**新实例**的句柄抹掉，startBot 随后看不到有进程在跑，
                    //   于是再起一个，第三个再把第二个 SIGKILL（rc=137）。
                    if (botProc == np) botProc = null;
                    logLine("BOT: exit rc=" + rc + " lifetimeMs=" + lifetimeMs);
                    if (rc != 0 && !botStopRequested) {
                        consecutiveEarlyExits = lifetimeMs < 10_000L ? (consecutiveEarlyExits + 1) : 0;
                        File botJsonFile = new File(files, "rootfs/opt/whale/qq-state/bot.json");
                        boolean staleBotJson = !botJsonFile.isFile() || botJsonFile.lastModified() < botSpawnAt;
                        if (staleBotJson) {
                            writeEarlyCrashBotJson(files, rc, lifetimeMs);
                        }
                        try {
                            org.json.JSONObject r = new org.json.JSONObject().put("id", "botProcessExit").put("threshold", 0).put("actual", rc);
                            org.json.JSONObject sn = new org.json.JSONObject()
                                    .put("phase", "process-exit")
                                    .put("rc", rc)
                                    .put("lifetimeMs", lifetimeMs)
                                    .put("staleBotJson", staleBotJson)
                                    .put("consecutiveEarlyExits", consecutiveEarlyExits)
                                    .put("botRestarts", botRestarts);
                            HealthEventWriter.write(files, "error", "BOT_EXIT_ABNORMAL", r, sn,
                                    "observed", "", "", "",
                                    "QQ 机器人容器进程异常退出（rc=" + rc + (rc == 137 ? " · SIGKILL" : "")
                                            + "，存活 " + Math.max(0L, lifetimeMs / 1000L) + "s）");
                        } catch (Throwable ignored) {}
                    } else if (rc == 0) {
                        consecutiveEarlyExits = 0;
                    }
                    // ★ 2026-11-27：若退出前状态已是风控被踢/票据过期/待人工登录，严禁 8s 循环自动重启加重风控！
                    com.whaleonebot.ui.QqAuthState lastAuth = com.whaleonebot.ui.QqAuthState.parseBotJson(readBotStateJson(files), botStateAgeMs(files));
                    if (consecutiveEarlyExits >= 3 && rc != 0 && !botStopRequested) {
                        logLine("BOT: 连续 " + consecutiveEarlyExits + " 次 10 秒内秒退 (rc=" + rc + ")，停止自动重启，请点击「导出诊断日志」排查 bot.log 末尾报错");
                        postOfflineNotification(this,
                                "QQ 机器人连续秒退（rc=" + rc + "）",
                                "已重试 " + consecutiveEarlyExits + " 次均在 10 秒内退出，已停止自动重启；请进 QQ 登录/启动页查看或导出诊断日志。",
                                "");
                    } else if (lastAuth.isOfflineAlert()) {
                        logLine("BOT: 处于需人工介入状态 (" + lastAuth.phase + "/" + lastAuth.offlineReason + ")，停止自动重启");
                    } else if (lastAuth.isFatalError() && botRestarts >= 3) {
                        logLine("BOT: 连续启动异常 (" + lastAuth.phase
                                + (lastAuth.error.isEmpty() ? "" : ": " + lastAuth.error)
                                + ") 已重试 " + botRestarts + " 次，停止自动重启，请复制诊断日志排查");
                    } else if (!botStopRequested && running && botRestarts < 20) {
                        // 若本次退出是容器已自计配额的受控重建或用户主动切号/重登干净重建，直接放行重拉避免双重扣减自杀！
                        String countedReason = consumeQuotaAlreadyCountedFlag(files);
                        if (countedReason != null) {
                            lastBotRestartAt = System.currentTimeMillis();
                            botRestarts++;
                            logLine("BOT: 容器受控干净重建（" + countedReason + "），2s 后直接拉起新子进程（避免双重扣减配额）");
                            try { Thread.sleep(2000); } catch (InterruptedException ignored) {}
                            if (!botStopRequested && running) startBot(this);
                        } else {
                            // ★ 2026-12-01 有限模式克制恢复：只有非 off 模式且共享 24h 重拉配额(<1)未用尽时，才复用快登重拉一次
                            com.whaleonebot.ui.KeepAliveProfile prof = readKeepAliveProfile(files);
                            if (!prof.effectiveHardFreezeRecovery()) {
                                logLine("BOT: 当前保活模式为关闭（off），停止自动重拉（请手动点「打开 QQ」恢复）");
                            } else if (!canConsumeDailyAutoRestart(files, prof)) {
                                logLine("BOT: 24 小时自动快登重拉配额已用尽（" + readDailyRestartCount(files) + "/" + prof.reloginMaxPerDay
                                        + "），停止自动重启并通知人工");
                                postOfflineNotification(this,
                                        "QQ 机器人已退出（今日自动恢复配额已用尽）",
                                        "为保护登录态已停止自动重拉，请打开 App 手动点「打开 QQ」或扫码恢复。",
                                        "");
                            } else {
                                recordDailyAutoRestart(files);
                                lastBotRestartAt = System.currentTimeMillis();
                                botRestarts++;
                                logLine("BOT: 有限模式复用快登态，8s 后重拉一次（24h 配额已记账，第 " + botRestarts + " 次）");
                                try { Thread.sleep(8000); } catch (InterruptedException ignored) {}
                                if (!botStopRequested && running && readKeepAliveProfile(files).effectiveHardFreezeRecovery()) startBot(this);
                            }
                        }
                    }
                } catch (Throwable t) { logLine("BOT FAIL: " + t); }
            }, "whale-bot").start();
            return START_STICKY;
        }
        if (worker == null || !worker.isAlive()) {
            worker = new Thread(new Runnable() { @Override public void run() { boot(); } }, "whale-boot");
            worker.start();
        }
        return START_STICKY;
    }

    /** 子进程尚未来得及写 bot.json 就秒退时，写入明确的 bot-start-failed 诊断态，绝不沿用上一代的陈旧 manual_logout。 */
    private static void writeEarlyCrashBotJson(File files, int rc, long lifetimeMs) {
        try {
            File stateDir = new File(files, "rootfs/opt/whale/qq-state");
            stateDir.mkdirs();
            String lastErrLine = "";
            File botLog = new File(stateDir, "bot.log");
            if (botLog.isFile() && botLog.length() > 0) {
                String tail = MainActivity.tail(botLog, 8);
                String[] lines = tail.split("\\r?\\n");
                for (int i = lines.length - 1; i >= 0; i--) {
                    String s = lines[i].trim();
                    if (!s.isEmpty()) {
                        lastErrLine = s.length() > 160 ? s.substring(0, 160) + "…" : s;
                        break;
                    }
                }
            }
            String errText = "early exit rc=" + rc + " (" + Math.max(0L, lifetimeMs) + "ms)"
                    + (lastErrLine.isEmpty() ? "" : " | " + lastErrLine);
            org.json.JSONObject obj = new org.json.JSONObject()
                    .put("phase", "bot-start-failed")
                    .put("error", errText)
                    .put("offlineReason", "bot-start-failed")
                    .put("offlineMessage", "QQ 进程启动后秒退（rc=" + rc + "），未写入新状态。"
                            + (lastErrLine.isEmpty() ? "请查看或导出诊断日志。" : (" 末行：" + lastErrLine)))
                    .put("needsManualLogin", false)
                    .put("canQuickLogin", false)
                    .put("at", now());
            File next = new File(stateDir, "bot.json.next");
            File target = new File(stateDir, "bot.json");
            java.nio.file.Files.write(next.toPath(), obj.toString(2).getBytes(java.nio.charset.StandardCharsets.UTF_8));
            java.nio.file.Files.move(next.toPath(), target.toPath(),
                    java.nio.file.StandardCopyOption.REPLACE_EXISTING, java.nio.file.StandardCopyOption.ATOMIC_MOVE);
        } catch (Throwable ignored) {}
    }

    @Override public void onDestroy() {
        log("service onDestroy");
        unregisterNetworkRecoveryCallback();
        if (alertWatcher != null) { alertWatcher.interrupt(); alertWatcher = null; }
        if (selfCheckSampler != null) { selfCheckSampler.interrupt(); selfCheckSampler = null; }
        releaseKeepAliveLocks();
        if(http!=null)http.stop();
        stopContainer();
        super.onDestroy();
    }

    /** 监听 Android 网络切换/恢复（Wi-Fi ↔ 流量 / 夜间重拨），防抖 5s 后温和唤醒容器会话（绝不杀进程）。 */
    private void registerNetworkRecoveryCallback() {
        try {
            android.net.ConnectivityManager cm =
                    (android.net.ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            android.net.ConnectivityManager.NetworkCallback cb = new android.net.ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(android.net.Network network) {
                    long now = System.currentTimeMillis();
                    if (now - lastNetWakeAt < 5000L) return;
                    lastNetWakeAt = now;
                    if (!running || !botRunning()) return;
                    if (!readKeepAliveProfile(svcFilesDir()).effectiveNetworkRecoveryWake()) return;
                    try {
                        sendBotCommand(ContainerService.this,
                                new org.json.JSONObject().put("action", "wake_session").put("reason", "network_available"));
                        logLine("NET_RECOVERY: dispatched gentle wake_session");
                    } catch (Throwable ignored) {}
                }
            };
            cm.registerDefaultNetworkCallback(cb);
            netCallback = cb;
        } catch (Throwable t) {
            android.util.Log.w("WhaleLog", "registerNetworkRecoveryCallback failed", t);
        }
    }

    private void unregisterNetworkRecoveryCallback() {
        android.net.ConnectivityManager.NetworkCallback cb = netCallback;
        netCallback = null;
        if (cb == null) return;
        try {
            android.net.ConnectivityManager cm =
                    (android.net.ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) cm.unregisterNetworkCallback(cb);
        } catch (Throwable ignored) {}
    }

    /** 后台每 5 秒检查一次本机 bot.json 状态跃迁：一旦进入被踢/票据过期/滑块/离线态即弹高优先级本地通知。 */
    // ---------------------------------------------------------------- D290 P4：自检持续化 + 假死判定 + 阈值可调
    // ★ 本段只记录，不做任何动作：不重启、不唤醒、不改任何既有阈值。

    /** 阈值与三档保活配置文件（Android 可写、容器只读；无损合并写入，绝不丢嵌套 keepalive）。 */
    public static File healthConfigFile(File files) {
        return new File(files, "rootfs/opt/whale/qq-state/health-config.json");
    }

    /** 24 小时自动快登重拉配额共享文件（与 container-bot.mjs 共享同一份时间戳数组）。 */
    public static File dailyRestartStampFile(File files) {
        return new File(files, "rootfs/opt/whale/qq-state/watchdog-restarts-daily.json");
    }

    public static String readHealthConfigRaw(File files) {
        try {
            File f = healthConfigFile(files);
            if (!f.isFile() || f.length() <= 0 || f.length() > 32768) return "";
            byte[] raw = java.nio.file.Files.readAllBytes(f.toPath());
            return new String(raw, java.nio.charset.StandardCharsets.UTF_8);
        } catch (Throwable ignored) {
            return "";
        }
    }

    /** 读取完整三档保活配置；旧版 v1（无 keepaliveMode）自动迁入「有限」模式并保留原静默阈值。 */
    public static com.whaleonebot.ui.KeepAliveProfile readKeepAliveProfile(File files) {
        String raw = readHealthConfigRaw(files);
        com.whaleonebot.ui.KeepAliveProfile prof = com.whaleonebot.ui.KeepAliveProfile.fromJson(raw);
        if (files != null && !raw.isEmpty() && prof.migratedFromV1) {
            saveKeepAliveProfile(null, files, prof, "旧版配置自动迁移至「有限」默认模式（保留原静默阈值）");
        }
        return prof;
    }

    /** 无损合并写入三档模式与精准调配配置，并同步更新系统闹钟排程与 CONFIG_CHANGED 留痕。 */
    public static boolean saveKeepAliveProfile(Context ctx, File files, com.whaleonebot.ui.KeepAliveProfile next, String summary) {
        if (files == null || next == null) return false;
        String existing = readHealthConfigRaw(files);
        com.whaleonebot.ui.KeepAliveProfile before = com.whaleonebot.ui.KeepAliveProfile.fromJson(existing);
        String merged = next.toMergedJson(existing);
        try {
            File target = healthConfigFile(files);
            File dir = target.getParentFile();
            if (dir != null && !dir.isDirectory() && !dir.mkdirs()) return false;
            byte[] bytes = merged.getBytes(java.nio.charset.StandardCharsets.UTF_8);
            File tmp = new File(target.getAbsolutePath() + ".next");
            java.io.FileOutputStream fos = new java.io.FileOutputStream(tmp, false);
            try {
                fos.write(bytes);
                fos.flush();
            } finally {
                try { fos.close(); } catch (Throwable ignored) { }
            }
            if (!tmp.renameTo(target)) {
                java.nio.file.Files.write(target.toPath(), bytes);
                try { tmp.delete(); } catch (Throwable ignored) { }
            }
        } catch (Throwable ignored) {
            return false;
        }
        if (ctx != null) {
            try { Watchdog.setEnabled(ctx, next.effectiveWatchdogEnabled()); } catch (Throwable ignored) { }
        }
        try {
            String note = (summary != null && !summary.trim().isEmpty())
                    ? summary
                    : ("保活策略变更：" + before.modeDisplayTitle() + " -> " + next.modeDisplayTitle());
            org.json.JSONObject rule = new org.json.JSONObject()
                    .put("id", "keepaliveProfile")
                    .put("threshold", before.silenceThresholdMs())
                    .put("actual", next.silenceThresholdMs());
            org.json.JSONObject snap = new org.json.JSONObject()
                    .put("phase", "config")
                    .put("beforeMode", before.mode)
                    .put("afterMode", next.mode)
                    .put("silenceThresholdMs", next.silenceThresholdMs())
                    .put("heartbeatFreezeSec", next.heartbeatFreezeSec)
                    .put("msfDownHoldSec", next.msfDownHoldSec)
                    .put("autoStartOnBoot", next.autoStartOnBoot)
                    .put("watchdogEnabled", next.watchdogEnabled);
            HealthEventWriter.write(files, "config", "CONFIG_CHANGED", rule, snap, "observed", "", "", "", note);
        } catch (Throwable ignored) { }
        return true;
    }

    public static int readDailyRestartCount(File files) {
        return readDailyRestartTimestamps(files).size();
    }

    private static java.util.List<Long> readDailyRestartTimestamps(File files) {
        java.util.List<Long> out = new java.util.ArrayList<Long>();
        if (files == null) return out;
        try {
            File f = dailyRestartStampFile(files);
            if (!f.isFile() || f.length() <= 0 || f.length() > 8192) return out;
            byte[] raw = java.nio.file.Files.readAllBytes(f.toPath());
            org.json.JSONArray arr = new org.json.JSONArray(new String(raw, java.nio.charset.StandardCharsets.UTF_8));
            long now = System.currentTimeMillis();
            for (int i = 0; i < arr.length(); i++) {
                long t = arr.optLong(i, 0L);
                if (t > 0L && now - t < 86_400_000L) out.add(t);
            }
        } catch (Throwable ignored) { }
        return out;
    }

    private static String consumeQuotaAlreadyCountedFlag(File files) {
        if (files == null) return null;
        try {
            File flag = new File(files, "rootfs/opt/whale/qq-state/quota-already-counted.flag");
            if (!flag.isFile()) return null;
            String raw = new String(java.nio.file.Files.readAllBytes(flag.toPath()), java.nio.charset.StandardCharsets.UTF_8);
            flag.delete();
            org.json.JSONObject obj = new org.json.JSONObject(raw);
            long at = obj.optLong("at", 0L);
            if (at > 0L && Math.abs(System.currentTimeMillis() - at) <= 60_000L) {
                return obj.optString("reason", "container_rebuild");
            }
        } catch (Throwable ignored) {}
        return null;
    }

    private static boolean canConsumeDailyAutoRestart(File files, com.whaleonebot.ui.KeepAliveProfile prof) {
        java.util.List<Long> list = readDailyRestartTimestamps(files);
        if (list.size() >= prof.reloginMaxPerDay) return false;
        long now = System.currentTimeMillis();
        for (Long t : list) {
            if (t != null && now - t < prof.reloginCooldownMs()) return false;
        }
        return true;
    }

    private static void recordDailyAutoRestart(File files) {
        if (files == null) return;
        try {
            java.util.List<Long> list = readDailyRestartTimestamps(files);
            list.add(System.currentTimeMillis());
            org.json.JSONArray arr = new org.json.JSONArray();
            for (Long t : list) arr.put(t.longValue());
            File f = dailyRestartStampFile(files);
            File dir = f.getParentFile();
            if (dir != null && !dir.isDirectory()) dir.mkdirs();
            java.nio.file.Files.write(f.toPath(), arr.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8));
        } catch (Throwable ignored) { }
    }

    public static boolean readHealthConfigSelfHeal(File files, boolean def) {
        if (files == null) return def;
        return !readKeepAliveProfile(files).isOff();
    }

    public static boolean setSelfHealEnabled(File files, boolean enabled) {
        if (files == null) return false;
        com.whaleonebot.ui.KeepAliveProfile cur = readKeepAliveProfile(files);
        com.whaleonebot.ui.KeepAliveProfile next = cur.withMode(enabled
                ? com.whaleonebot.ui.KeepAliveProfile.MODE_LIMITED
                : com.whaleonebot.ui.KeepAliveProfile.MODE_OFF);
        return saveKeepAliveProfile(null, files, next,
                "切换全局模式：" + cur.modeDisplayTitle() + " -> " + next.modeDisplayTitle());
    }

    public static long readHealthConfigSilenceMs(File files, long def) {
        if (files == null) return def;
        return readKeepAliveProfile(files).silenceThresholdMs();
    }

    public static boolean writeHealthConfig(File files, long silenceThresholdMs) {
        return writeHealthConfig(files, silenceThresholdMs, null);
    }

    public static boolean writeHealthConfig(File files, long silenceThresholdMs, Boolean selfHeal) {
        if (files == null) return false;
        com.whaleonebot.ui.KeepAliveProfile cur = readKeepAliveProfile(files);
        int mins = (int) Math.max(10L, Math.min(360L, Math.round(silenceThresholdMs / 60_000.0)));
        com.whaleonebot.ui.KeepAliveProfile next = cur.withSilenceThresholdMin(mins);
        if (selfHeal != null) {
            next = next.withMode(selfHeal.booleanValue()
                    ? com.whaleonebot.ui.KeepAliveProfile.MODE_LIMITED
                    : com.whaleonebot.ui.KeepAliveProfile.MODE_OFF);
        }
        return saveKeepAliveProfile(null, files, next,
                "静默阈值 " + cur.silenceThresholdMin + " 分钟 -> " + next.silenceThresholdMin + " 分钟");
    }

    /** 保活自检持续采样（30s tick；6 项自检每 5 分钟一次）+ 心跳假死判定。 */
    private void startSelfCheckSampler() {
        if (selfCheckSampler != null && selfCheckSampler.isAlive()) return;
        Thread th = new Thread(new Runnable() {
            @Override public void run() {
                int tick = 0;
                while (!Thread.currentThread().isInterrupted()) {
                    try {
                        Thread.sleep(30_000L);
                        if (!running) continue;
                        final File files = svcFilesDir();
                        checkHeartbeatFreeze(files);
                        if (tick % 2 == 0) samplePlatformHealthTransitions(files);
                        if (tick++ % 10 == 0) sampleSelfCheckOnce(files);
                    } catch (InterruptedException ie) {
                        Thread.currentThread().interrupt();
                        break;
                    } catch (Throwable ignored) { }
                }
            }
        }, "whale-selfcheck");
        th.setDaemon(true);
        selfCheckSampler = th;
        th.start();
    }

    private final java.util.Map<String, String> lastPlatformStates = new java.util.HashMap<>();

    /**
     * [layer: shell-android] 跨平台（B 站 / 抖音）会话状态跃迁采集（Q1 拍板）：
     * 仅在状态跃迁至失效/风控/报错时记 1 条高价值事件，绝不重复刷屏。
     */
    private void samplePlatformHealthTransitions(File files) {
        if (files == null) return;
        try {
            // 1. B 站托管槽位
            for (com.whaleonebot.ui.BotRegistry.Bot b : com.whaleonebot.ui.BotRegistry.list()) {
                for (com.whaleonebot.ui.BotRegistry.Binding row : b.bindings) {
                    if (!row.hostedBili()) continue;
                    String key = "bili:" + b.id + ":" + row.id;
                    org.json.JSONObject bs = ContainerService.biliProtocolStatus(b.id, row.id);
                    String st = bs == null ? "" : bs.optString("state", "");
                    String prev = lastPlatformStates.get(key);
                    lastPlatformStates.put(key, st);
                    if (st.isEmpty() || st.equals(prev)) continue;
                    if ("reauth_required".equals(st) || "expired".equals(st) || "error".equals(st)) {
                        String code = "error".equals(st) ? "BILI_ERROR" : "BILI_SESSION_EXPIRED";
                        String msg = bs == null ? "" : bs.optString("refreshSummary", bs.optString("error", ""));
                        org.json.JSONObject sn = new org.json.JSONObject()
                                .put("phase", st).put("platform", "bilibili")
                                .put("bot", b.name).put("uid", row.accountId);
                        HealthEventWriter.write(files, "platform", code,
                                new org.json.JSONObject().put("id", "biliState").put("actual", st),
                                sn, "observed", "", "", "",
                                "B 站(" + b.name + " UID " + row.accountId + ") 状态变为 " + st + (msg.isEmpty() ? "" : "：" + msg));
                    }
                }
                // 2. 抖音登录态
                String dKey = "douyin:" + b.id;
                com.whaleonebot.ui.DouyinSettings.SessionSummary dy =
                        com.whaleonebot.ui.DouyinSettings.sessionSummary(this, b.id);
                if (dy != null && dy.saved) {
                    String st = dy.state == null ? "" : dy.state;
                    String prev = lastPlatformStates.get(dKey);
                    lastPlatformStates.put(dKey, st);
                    if (!st.isEmpty() && !st.equals(prev) && ("expired".equals(st) || "error".equals(st))) {
                        String code = "error".equals(st) ? "DOUYIN_ERROR" : "DOUYIN_SESSION_EXPIRED";
                        org.json.JSONObject sn = new org.json.JSONObject()
                                .put("phase", st).put("platform", "douyin").put("bot", b.name);
                        HealthEventWriter.write(files, "platform", code,
                                new org.json.JSONObject().put("id", "douyinState").put("actual", st),
                                sn, "observed", "", "", "",
                                "抖音(" + b.name + ") 状态变为 " + st + (dy.lastError == null || dy.lastError.isEmpty() ? "" : "：" + dy.lastError));
                    }
                }
            }
        } catch (Throwable ignored) { }
    }

    /** 读本地假死判定阈值（keepalive.halfDead.heartbeatFreezeMs，默认 180s）。 */
    public static long readHealthConfigHeartbeatFreezeMs(File files, long def) {
        if (files == null) return def;
        return readKeepAliveProfile(files).heartbeatFreezeMs();
    }

    /** 读每日闹钟拉活熔断阈值（keepalive.system.watchdogFusePerDay，默认 5）。 */
    public static int readHealthConfigWatchdogFuse(File files, int def) {
        if (files == null) return def;
        return readKeepAliveProfile(files).watchdogFusePerDay;
    }

    private volatile boolean freezeGentleAttempted = false;
    private volatile long freezeGentleAt = 0L;
    private volatile boolean freezeRecoveryTried = false;

    /**
     * 外部本地硬冻结监测与克制三阶恢复（零网络包、零风控）：
     * - 仅在 `/proc` 进程仍在运行且 `bot.json`（无年龄解析）声称在线时判定；
     * - 冻结达 `heartbeatFreezeMs`（有限默认 3 分钟）记 LOCAL_FREEZE；
     * - 有限模式下走克制三阶：① 先发 1 次不掐网温和唤醒 → ② 60 秒后仍冻结且 24h 配额(<1)可用则复用快登重拉 1 次 → ③ 否则弹高优告警转人工。
     */
    private void checkHeartbeatFreeze(File files) {
        try {
            File botJson = new File(files, "rootfs/opt/whale/qq-state/bot.json");
            if (!botJson.isFile()) return;
            if (!hasLiveBotProcess()) {
                freezeLatch = false;
                freezeGentleAttempted = false;
                freezeGentleAt = 0L;
                freezeRecoveryTried = false;
                return;
            }
            com.whaleonebot.ui.QqAuthState auth =
                    com.whaleonebot.ui.QqAuthState.parseBotJson(readBotStateJson(files));
            if (auth == null || !auth.isOnline()) {
                freezeLatch = false;
                freezeGentleAttempted = false;
                freezeGentleAt = 0L;
                freezeRecoveryTried = false;
                return;
            }
            com.whaleonebot.ui.KeepAliveProfile prof = readKeepAliveProfile(files);
            long freezeThresholdMs = prof.heartbeatFreezeMs();
            long now = System.currentTimeMillis();
            long age = Math.max(0L, now - botJson.lastModified());
            boolean frozen = age > freezeThresholdMs;
            if (frozen && !freezeLatch) {
                freezeLatch = true;
                lastFreezeEventAt = now;
                freezeGentleAttempted = false;
                freezeGentleAt = 0L;
                freezeRecoveryTried = false;
                org.json.JSONObject rule = new org.json.JSONObject()
                        .put("id", "heartbeatAge").put("threshold", freezeThresholdMs).put("actual", age);
                org.json.JSONObject snap = new org.json.JSONObject()
                        .put("phase", auth.phase).put("heartbeatAgeMs", age).put("mode", prof.mode);
                HealthEventWriter.write(files, "judge", "LOCAL_FREEZE", rule, snap, "observed", "", "", "",
                        "在线态下进程仍在运行但 bot.json 超过 " + (freezeThresholdMs / 1000L) + "s 未更新：确认本地硬冻结");
            }
            if (frozen && freezeLatch && prof.effectiveHardFreezeRecovery()) {
                if (!freezeGentleAttempted) {
                    freezeGentleAttempted = true;
                    freezeGentleAt = now;
                    try {
                        sendBotCommand(this, new org.json.JSONObject()
                                .put("action", "wake_session").put("reason", "limited_freeze_gentle"));
                        logLine("LIMITED_FREEZE_GENTLE: 本地硬冻结已达 " + (age / 1000L) + "s，先发 1 次不掐网温和唤醒");
                    } catch (Throwable ignored) { }
                } else if (!freezeRecoveryTried && freezeGentleAt > 0L && (now - freezeGentleAt >= 60_000L)) {
                    freezeRecoveryTried = true;
                    if (auth.canQuickLogin && canConsumeDailyAutoRestart(files, prof)) {
                        recordDailyAutoRestart(files);
                        org.json.JSONObject rule = new org.json.JSONObject()
                                .put("id", "limitedFreezeRecover").put("threshold", prof.reloginMaxPerDay).put("actual", 1);
                        org.json.JSONObject snap = new org.json.JSONObject()
                                .put("phase", auth.phase).put("heartbeatAgeMs", age);
                        HealthEventWriter.write(files, "action", "LIMITED_FREEZE_RECOVER", rule, snap, "observed", "", "", "",
                                "本地硬冻结且温和唤醒 60s 无效，动用 24h 唯一配额复用快登态重拉 QQ");
                        logLine("LIMITED_FREEZE_RECOVER: 温和唤醒无效，使用 24h 配额复用快登重拉 QQ");
                        stopBot(false, this);
                        waitStaleClear(800L);
                        if (!botStopRequested && running) startBot(this);
                    } else {
                        String reason = auth.canQuickLogin ? "24h 自动恢复配额已用尽" : "无可用快登票据";
                        logLine("LIMITED_FREEZE_GIVE_UP: " + reason + "，停手并通知人工");
                        postOfflineNotification(this,
                                "QQ 机器人进程硬冻结，需要手动恢复",
                                "检测到 QQ 本地心跳停更超过 " + (age / 1000L) + " 秒（" + reason + "），请点开 App 手动处理。",
                                "");
                    }
                }
            } else if (!frozen && freezeLatch) {
                freezeLatch = false;
                freezeGentleAttempted = false;
                freezeGentleAt = 0L;
                freezeRecoveryTried = false;
                org.json.JSONObject rule = new org.json.JSONObject()
                        .put("id", "heartbeatAge").put("threshold", freezeThresholdMs).put("actual", age);
                org.json.JSONObject snap = new org.json.JSONObject()
                        .put("phase", auth.phase)
                        .put("heartbeatAgeMs", age)
                        .put("frozenForMs", lastFreezeEventAt > 0 ? now - lastFreezeEventAt : 0L);
                HealthEventWriter.write(files, "judge", "LOCAL_FREEZE_CLEARED", rule, snap, "observed", "", "", "",
                        "心跳恢复更新");
            }
        } catch (Throwable ignored) { }
    }

    /** 跑一次 6 项保活自检并落盘：每次都记采样，项有变化时另记一条跃迁。 */
    private void sampleSelfCheckOnce(File files) {
        try {
            com.whaleonebot.ui.KeepAliveInspector.Summary s =
                    com.whaleonebot.ui.KeepAliveInspector.inspect(this);
            if (s == null) return;
            StringBuilder sig = new StringBuilder();
            org.json.JSONObject items = new org.json.JSONObject();
            for (com.whaleonebot.ui.KeepAliveInspector.CheckItem it : s.items) {
                items.put(it.key, it.ok);
                sig.append(it.key).append('=').append(it.ok ? '1' : '0').append(';');
            }
            String signature = sig.toString();
            org.json.JSONObject rule = new org.json.JSONObject()
                    .put("id", "selfCheckScore").put("threshold", 90L).put("actual", s.score);
            org.json.JSONObject snap = new org.json.JSONObject()
                    .put("phase", "selfcheck").put("items", items)
                    .put("passed", s.passedCount).put("total", s.totalCount).put("badge", s.badge);
            HealthEventWriter.write(files, "selfcheck", "SELFCHECK_SAMPLE", rule, snap, "observed", "", "", "",
                    "score=" + s.score + " " + s.passedCount + "/" + s.totalCount + " " + s.badge);
            if (!lastSelfCheckSignature.isEmpty() && !signature.equals(lastSelfCheckSignature)) {
                HealthEventWriter.write(files, "selfcheck", "SELFCHECK_FLIP", rule, snap, "observed", "", "", "",
                        "自检项变化 " + lastSelfCheckSignature + " -> " + signature);
            }
            lastSelfCheckSignature = signature;
        } catch (Throwable ignored) { }
    }

    /** 判断当前是否处于夜间免打扰时段（23:00–08:00），当 notifyAroundClock=false 时跳过夜间推送。 */
    private static boolean isInQuietHoursNow() {
        java.util.Calendar cal = java.util.Calendar.getInstance();
        int hour = cal.get(java.util.Calendar.HOUR_OF_DAY);
        return hour >= 23 || hour < 8;
    }

    private void startOfflineAlertWatcher() {
        if (alertWatcher != null && alertWatcher.isAlive()) return;
        Thread th = new Thread(() -> {
            while (!Thread.currentThread().isInterrupted()) {
                try {
                    Thread.sleep(5000L);
                    if (!running) continue;
                    File fDir = svcFilesDir();
                    com.whaleonebot.ui.QqAuthState st =
                            com.whaleonebot.ui.QqAuthState.parseBotJson(readBotStateJson(fDir), botStateAgeMs(fDir));
                    if (st.isOnline()) {
                        lastAlertSignature = "";
                    } else if ("kicked-offline".equals(st.phase)
                            || "token-expired".equals(st.phase)
                            || "waiting-manual-login".equals(st.phase)
                            || st.isSsoTicketInvalid()
                            || st.isAnomalyDegraded()
                            || ("degraded".equals(st.phase) && (st.needsManualLogin || (st.offlineReason != null && !st.offlineReason.isEmpty())))) {
                        // 排除用户主动「安全下线/切换账号」造成的 waiting-manual-login，避免自己点下线还弹告警
                        if ("waiting-manual-login".equals(st.phase)
                                && ("manual_logout".equals(st.offlineReason) || "switch_account".equals(st.offlineReason))) {
                            continue;
                        }
                        com.whaleonebot.ui.KeepAliveProfile prof = readKeepAliveProfile(fDir);
                        if (!prof.notifyAroundClock && isInQuietHoursNow()) {
                            continue;
                        }
                        String sig = st.phase + "|" + st.offlineReason + "|" + st.verifyAt + "|" + st.isSsoTicketInvalid()
                                + "|" + st.isAnomalyDegraded() + "|" + st.lastMsfError + "|" + st.lastOutboundFailCode;
                        if (!sig.equals(lastAlertSignature)) {
                            lastAlertSignature = sig;
                            postOfflineNotification(
                                    ContainerService.this,
                                    "QQ 机器人：" + st.shortBadge(true),
                                    st.detailMessage(true),
                                    null);
                        }
                    }
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    break;
                } catch (Throwable ignored) {}
            }
        }, "whale-offline-alert");
        th.setDaemon(true);
        alertWatcher = th;
        th.start();
    }

    private synchronized void acquireKeepAliveLocks() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "whaleonebot:container");
                    wakeLock.setReferenceCounted(false);
                }
            }
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire();
            }
        } catch (Throwable t) {
            android.util.Log.w("WhaleLog", "acquire wakeLock failed", t);
        }
        try {
            if (wifiLock == null) {
                WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                if (wm != null) {
                    @SuppressWarnings("deprecation")
                    int mode = WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                    wifiLock = wm.createWifiLock(mode, "whaleonebot:wifi");
                    wifiLock.setReferenceCounted(false);
                }
            }
            if (wifiLock != null && !wifiLock.isHeld()) {
                wifiLock.acquire();
            }
        } catch (Throwable t) {
            android.util.Log.w("WhaleLog", "acquire wifiLock failed", t);
        }
    }

    private synchronized void releaseKeepAliveLocks() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Throwable ignored) {}
        try {
            if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        } catch (Throwable ignored) {}
    }

    // ------------------------------------------------------------------ boot

    private void boot() {
        try {
            File files = svcFilesDir();
            File bin = new File(files, "bin");
            File logs = new File(files, "logs");
            File rootfs = new File(files, "rootfs");
            File tmp = new File(files, "tmp");
            // The authenticated first-use installer atomically creates rootfs; do not pre-create an empty one.
            mkdirs(bin, logs, tmp);
            logw = new PrintWriter(new FileOutputStream(new File(logs, "container.log"), true), true);
            logFile = new File(logs, "container.log");
            log("=== boot " + now() + " ===");

            log("释放运行时（proot / busybox / 依赖库）");
            extractAsset("proot", new File(bin, "proot"), 0755);
            extractAsset("libtalloc.so.2", new File(bin, "libtalloc.so.2"), 0644);
            extractAsset("libandroid-shmem.so", new File(bin, "libandroid-shmem.so"), 0644);
            extractAsset("busybox", new File(bin, "busybox"), 0755);
            extractAsset("libbusybox.so.1.38.0", new File(bin, "libbusybox.so.1.38.0"), 0644);
            extractAsset("libandroid-selinux.so", new File(bin, "libandroid-selinux.so"), 0644);
            extractAsset("libpcre2-8.so", new File(bin, "libpcre2-8.so"), 0644);
            // proot 需要它自己的 loader（编译期路径 <prefix>/libexec/proot/loader）；
            // 我们把 files/ 当作 termux 的 usr 之外的 prefix，所以放到 files/libexec/proot/。
            File ld = new File(files, "libexec/proot");
            mkdirs(ld);
            extractAsset("libexec/proot/loader", new File(ld, "loader"), 0755);
            extractAsset("libexec/proot/loader32", new File(ld, "loader32"), 0755);

            File envReceipt=new File(rootfs,".whale-public-environment");
            final boolean managedImage=envReceipt.isFile();
            if(managedImage && (!new File(rootfs,"bin/bash").isFile()||!new File(rootfs,"usr/bin/node").isFile())){writeRootfsState(false,"公共运行环境不完整；请修复后再启动");return;}
            if (!managedImage && !isRootfsReady(rootfs)) {writeRootfsState(false,"请在设置 → 机器人下载核心并准备公共环境；旧环境包不再导入");return;}
            log("rootfs ok: " + rootfs);
        writeRootfsState(true, "");
            // 登录脚本随 APK 走（每次启动覆盖 rootfs 里的旧副本）。
            // 这样「出码 + 拉起手机 QQ」的改动只需重装 APK，不必重打 1.2GB 的 rootfs 包。
            File whaleDir = new File(rootfs, "opt/whale");
            mkdirs(whaleDir);
            mkdirs(new File(whaleDir, "qq-state"));
            String apkStamp = currentApkStamp();
            File stampFile = new File(whaleDir, ".whale-assets-stamp");
            String prevStamp = "";
            try {
                if (stampFile.isFile()) {
                    prevStamp = new String(java.nio.file.Files.readAllBytes(stampFile.toPath()), java.nio.charset.StandardCharsets.UTF_8).trim();
                }
            } catch (Throwable ignored) {}
            File bridgeDir = new File(new File(rootfs, "qq-onebot/src"), "bridge");
            File healthDir = new File(whaleDir, "health");
            boolean assetsIntact = !apkStamp.isEmpty() && apkStamp.equals(prevStamp)
                    && new File(whaleDir, "container-bot.mjs").isFile()
                    && new File(whaleDir, "container-watchdog.mjs").isFile()
                    // D290：健康事件三件套也纳入完整性判据 —— 被清掉就必须重新释放，否则 writer 起不来只剩静默。
                    && new File(whaleDir, "container-health-writer.mjs").isFile()
                    && new File(healthDir, "events.mjs").isFile()
                    && new File(healthDir, "settlement.mjs").isFile()
                    && new File(bridgeDir, "native-bridge.mjs").isFile()
                    && new File(rootfs, "qq-onebot/src/service.mjs").isFile();
            if (!assetsIntact) {
                extractAssetAlways("container-login.mjs", new File(whaleDir, "container-login.mjs"), 0644);
                extractAssetAlways("container-bot.mjs", new File(whaleDir, "container-bot.mjs"), 0644);
                extractAssetAlways("container-watchdog.mjs", new File(whaleDir, "container-watchdog.mjs"), 0644);
                // —— D290 健康事件（契约 §1 / §7）：事件模型 + 四象限结算 + 独立落盘 worker。
                //   worker 必须以 --whale-health-writer 起（见 container-bot.mjs），命令行含该标记才不会被
                //   purgeStale / hasStaleBotOrAgent 当 stale 清掉。
                mkdirs(healthDir);
                extractAssetAlways("health/events.mjs", new File(healthDir, "events.mjs"), 0644);
                extractAssetAlways("health/settlement.mjs", new File(healthDir, "settlement.mjs"), 0644);
                // [layer: environment] 保活参数契约（默认值 + 用户可调 + 上下限防呆）。
                // container-bot.mjs 以相对路径 import ./health/keepalive-config.mjs，缺了它不会崩
                // （动态 import 已 try/catch），但用户的自定义设置会全部退回默认值。
                extractAssetAlways("health/keepalive-config.mjs", new File(healthDir, "keepalive-config.mjs"), 0644);
                extractAssetAlways("container-health-writer.mjs", new File(whaleDir, "container-health-writer.mjs"), 0644);
                extractAssetAlways("binding-host.mjs", new File(whaleDir,"binding-host.mjs"),0644);
                extractAssetAlways("bili-protocol-host.mjs",new File(whaleDir,"bili-protocol-host.mjs"),0644);
                File whaleNativeDir = new File(whaleDir, "native");
                mkdirs(whaleNativeDir);
                try { extractAssetAlways("native/libwhale-device.so", new File(whaleNativeDir, "libwhale-device.so"), 0755); }
                catch (Throwable t) { logLine("device shim: " + t); }
                mkdirs(bridgeDir);
                for(String n:new String[]{"error.mjs","native-bridge.mjs","qq-profile.mjs","rkey.mjs","web-cgi.mjs"}){
                    try { extractAssetAlways("bridge/"+n,new File(bridgeDir,n),0644); } catch (Throwable ignored) {}
                }
                extractAssetTree("qq-protocol", new File(rootfs, "qq-onebot/src"), 0644);
                // 同步最新版本 B 站协议层核心至 legacy rootfs（与 ManagedBiliHost 保持同源）
                File legacyBiliDir = new File(whaleDir, "bili-protocol/src/platforms/bilibili");
                if (legacyBiliDir.isDirectory()) {
                    try { extractAssetAlways("bili-client.mjs", new File(legacyBiliDir, "client.mjs"), 0644); } catch (Throwable ignored) {}
                    try { extractAssetAlways("authorized-client.mjs", new File(legacyBiliDir, "authorized-client.mjs"), 0644); } catch (Throwable ignored) {}
                    try { extractAssetAlways("bili-passport.mjs", new File(legacyBiliDir, "passport.mjs"), 0644); } catch (Throwable ignored) {}
                }
                if (!apkStamp.isEmpty()) {
                    try { writeUtf8(stampFile, apkStamp + "\n"); } catch (Throwable ignored) {}
                }
            } else {
                log("assets stamp matched (" + apkStamp + "), fast-skipped redundant copy");
            }
            // ★ 2026-12-05 全新用户根治：environment.bin 内仅在 /opt/whale/node_modules 安装了 ws，
            //   /qq-onebot/src/transport/server.mjs 位于 /qq-onebot 树下，Node ESM 向上查找不到 /opt/whale/node_modules，
            //   导致新手机首装登录成功后立刻报 ERR_MODULE_NOT_FOUND(ws)！此处无条件补齐软链与 package.json。
            try {
                File qqOnebotDir = new File(rootfs, "qq-onebot");
                mkdirs(qqOnebotDir);
                File qqPkg = new File(qqOnebotDir, "package.json");
                if (!qqPkg.isFile()) {
                    writeUtf8(qqPkg, "{\"name\":\"whale-onebot\",\"type\":\"module\",\"private\":true}\n");
                }
                File optNodeModules = new File(whaleDir, "node_modules");
                File qqNodeModules = new File(qqOnebotDir, "node_modules");
                if (optNodeModules.isDirectory() && !qqNodeModules.exists()) {
                    try { qqNodeModules.delete(); } catch (Throwable ignored) {}
                    try {
                        android.system.Os.symlink("../opt/whale/node_modules", qqNodeModules.getAbsolutePath());
                        logLine("linked /qq-onebot/node_modules -> ../opt/whale/node_modules");
                    } catch (Throwable linkErr) {
                        logLine("link /qq-onebot/node_modules failed: " + linkErr);
                    }
                }
            } catch (Throwable nmErr) {
                logLine("ensure /qq-onebot node_modules failed: " + nmErr);
            }
            // ★ 2026-11-24 修正：native 桥与那 525 个图形库**只在「内置环境」这条路上释放**。
            //   legacy（debug 的老 Debian rootfs）本来就有这些，且版本更新；无条件覆盖会把它换成旧库，
            //   真机后果是 QQ 内核每收一条消息都打 `dlsym failed NodeContextifyContextMetrics1`，
            //   协议端 online 起不来、发送侧 http identity probe 一直被拒（机器人"活着但不回话"）。
            if(managedImage){
            // [layer: shell-android] 外壳层释放协议端 ARM64 原生桥产物到容器 /opt/whale/native/。
            // loader.node 已于 2026-11-25 改用 dladdr 同目录解析 libonebot-node-host.so（src/native/loader-bootstrap.cc），
            // 彻底根治旧编译机绝对路径硬编码，原 /mnt/d/qq-onebot/.tmp/... 伪造目录补偿层已按 P3 删除。
            File nativeDir=new File(whaleDir,"native");
            mkdirs(nativeDir);
            for(String n:new String[]{"loader.node","libonebot-node-host.so","consumer.node","probe.node"}){
                extractAssetAlways("native/"+n,new File(nativeDir,n),0700);
            }
            // ★ 2026-11-24 真机事故：QQ 的 wrapper.node（Electron/Chromium）依赖一整套图形库
            //   （libX11 / libxcb / libglib / libvips …）。内置环境是"只够跑 node"的迷你系统，缺这些 ——
            //   真机日志：FATAL Error: libX11.so.6: cannot open shared object file（container-login.mjs:35）。
            //   assets/native/gui 里是 38 个实体 + 其 SONAME 别名（共 12 MB），释放进 rootfs 的系统库目录。
            File sysLib=new File(rootfs,"usr/lib/aarch64-linux-gnu");
            mkdirs(sysLib);
            // 增加印记跳过重复覆写 525 个基础图形库（138MB），消除每次启动长达数十秒的 IO 阻塞与 chmod 风暴
            File guiStamp=new File(sysLib,".whale-gui-ready-v1");
            if(!guiStamp.isFile()){
                try{
                    String[] gui=getAssets().list("native/gui");
                    if(gui!=null){
                        for(String g:gui){
                            File targetLib=new File(sysLib,g);
                            if(!targetLib.isFile() || targetLib.length()==0) extractAssetAlways("native/gui/"+g,targetLib,0644);
                        }
                    }
                    guiStamp.createNewFile();
                    logLine("native/gui: 基础运行库已增量就绪");
                }catch(Exception e){
                    android.util.Log.w("WhaleLog","释放 native/gui 失败",e);
                }
            }
            }

            File bash = new File(rootfs, "usr/bin/bash");
            log("bash canExec=" + bash.canExecute() + " size=" + bash.length());

            File prootBin = new File(bin, "proot");
            if (!prootBin.isFile()) { log("!! proot 缺失"); return; }

            List<String> cmd = new ArrayList<>();
            cmd.add(prootBin.getAbsolutePath());
            cmd.add("--root-id"); cmd.add("--cwd=/root"); cmd.add("-L");
            cmd.add("--link2symlink"); cmd.add("--sysvipc"); cmd.add("--kill-on-exit");
            // ★ 统一全链路设备指纹内核版本为 6.1.0-28-arm64（与 containerBuilder 保持一致，消除 6.2.1-perf 漂移）
            cmd.add("--kernel-release=6.1.0-28-arm64");
            cmd.add("-b"); cmd.add("/dev"); cmd.add("-b"); cmd.add("/proc"); cmd.add("-b"); cmd.add("/sys");
            cmd.add("-r"); cmd.add(rootfs.getAbsolutePath());
            cmd.add("/bin/bash"); cmd.add("-lc");
            if(managedImage){cmd.add("exec /usr/bin/node --input-type=module -e \"import {DatabaseSync} from 'node:sqlite';const db=new DatabaseSync(':memory:');db.close();console.log('--- container ready ---');setInterval(()=>{},3600000)\"");}
            else cmd.add("export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin;"
                    + " export HOME=/root; export LANG=C.UTF-8;"
                    + " echo NODE=$(node -v 2>&1);"
                    + " echo PY=$(python3 -V 2>&1);"
                    + " echo FFMPEG=$(ffmpeg -version 2>&1 | head -1);"
                    + " echo GIT=$(git --version 2>&1);"
                    + " echo UV=$(uv --version 2>&1);"
                    + " echo DEBIAN=$(cat /etc/debian_version 2>&1);"
                    + " echo '--- container ready ---';"
                    + " exec sleep 100000000");

            ProcessBuilder pb = new ProcessBuilder(cmd);
            Map<String, String> env = pb.environment();
            env.put("LD_LIBRARY_PATH", bin.getAbsolutePath());
            env.put("PROOT_TMP_DIR", tmp.getAbsolutePath());
            env.put("PROOT_NO_SECCOMP", "1");
            // proot 默认去 <termux模仿的prefix>/libexec/proot/loader 找它的 loader；
            // 那个路径属于 Termux（读不到 → execve 全部 Permission denied），必须指到我们自己的。
            env.put("PROOT_LOADER", new File(new File(files, "libexec/proot"), "loader").getAbsolutePath());
            env.put("TMPDIR", tmp.getAbsolutePath());
            pb.redirectErrorStream(true);

            // ★ 每次重新起容器都要把「已自动拉起机器人」的闩复位：
            // 这个标记是 static volatile，会跨「停止容器 → 启动容器」保留，
            // 于是同一个 App 进程里第二次起容器时机器人不会自己回来（2026-11-23 05:07 真机复现）。
            autoBotStarted = false;
            log("exec proot -> /bin/bash -lc <版本检查>");
            proc = pb.start();
            running = true;
            containerPid = pidOf(proc);
            log("容器 pid=" + containerPid);
            BufferedReader r = new BufferedReader(new InputStreamReader(proc.getInputStream(), "UTF-8"));
            String line;
            boolean savedBindingsChecked=false;
            while ((line = r.readLine()) != null) {
                log("[container] " + line);
                if(!savedBindingsChecked && line.contains("--- container ready ---")){savedBindingsChecked=true;InstalledRuntimeHost.containerReady(this);SavedBindingStartup.onReady(this);}
                // 容器一就绪就把机器人拉起来 —— 但**要看是谁把我们拉起来的**（C1，2026-11-29 裁定）：
                //   · 闹钟（watchdog）拉回来的 = 我们是被系统杀掉的 ⇒ 自动恢复 QQ；
                //   · 人打开 App 的 = 他可能只想看一眼状态 ⇒ 只起容器与 Agent，QQ 等他自己点。
                // 这样"人打开一次"不会再被算成一次自动重登（每次重登都是一次可被打分的鉴权事件）。
                // ★★ 2026-11-29 现场：用户"划掉重开"后仍显示健康正常、QQ 却离线 —— 因为 bot.json 是 8 小时前的尸体。
                //    客观判据：bot.json 的 mtime 超过 120s ⇒ 没有任何进程在写它 ⇒ 机器人没在跑 ⇒ 自动拉起。
                //    （拉起属于"恢复"而非"额外登录"：服务端那边本来就已经是离线态。）
                // ★★ 2026-11-29 20:25 现场补正：只看 mtime 不够。装包/force-stop 之后 bot.json 是**临死前刚写的**
                //    （mtime 新鲜），于是判成"机器人在跑"、永远不拉起。所以再加一条客观事实：/proc 里有没有活的 bot 进程。
                File staleBot = new File(files, "rootfs/opt/whale/qq-state/bot.json");
                boolean botStateStale = !staleBot.isFile()
                        || (System.currentTimeMillis() - staleBot.lastModified() > 120_000L);
                boolean noLiveBot = !hasLiveBotProcess();
                // ★ 2026-12-01 三档全局保活模式（默认「有限」）：
                //   - 关闭(off)：绝不自动拉 QQ，全交人工；
                //   - 有限(limited)：若启用了「启动/更新后复用快登」且上次并非被踢/令牌过期/需验证态，
                //     容器就绪后自动拉起 QQ 复用快速登录态（快登失败后立刻停在人工态，绝不自动刷码）；
                //   - 用户显式点击「打开 QQ」（pendingUserStartQq）则无条件执行一次。
                final com.whaleonebot.ui.KeepAliveProfile kaProf = readKeepAliveProfile(files);
                final com.whaleonebot.ui.QqAuthState prevAuth =
                        com.whaleonebot.ui.QqAuthState.parseBotJson(readBotStateJson(files));
                final boolean prevNeedsManual = prevAuth != null
                        && ("kicked-offline".equals(prevAuth.phase)
                            || "token-expired".equals(prevAuth.phase)
                            || "verify-required".equals(prevAuth.phase));
                final boolean userRequestedQq = pendingUserStartQq && !botStopRequested;
                boolean autoPullQq = userRequestedQq
                        || (kaProf.effectiveAutoStartOnBoot()
                            && !botStopRequested
                            && !prevNeedsManual
                            && ("watchdog".equals(launchSource) || botStateStale || noLiveBot));
                if (!managedImage && !autoBotStarted && line.contains("--- container ready ---")
                        && BindingControl.legacy(files, true) && autoPullQq) {
                    autoBotStarted = true;
                    pendingUserStartQq = false;
                    if (userRequestedQq) log("容器就绪 → 执行用户点击的「打开 QQ」请求");
                    else log("容器就绪 → 保活模式=" + kaProf.mode + "（来源=" + launchSource + "），自动拉起 QQ 复用快速登录态");
                    startBot(this);
                } else if (!managedImage && line.contains("--- container ready ---")
                        && BindingControl.legacy(files, true) && !autoPullQq && !autoBotStarted) {
                    autoBotStarted = true;
                    if (botStopRequested) log("容器就绪 → 用户已主动「关闭 QQ」，不自动拉起（等他点「打开 QQ」）");
                    else if (kaProf.isOff()) log("容器就绪 → 全局保活模式=关闭，按裁定不自动拉起 QQ（交人工点「打开 QQ」）");
                    else if (prevNeedsManual) log("容器就绪 → 上次登录态已失效（" + prevAuth.phase + "），不再盲目重拉，等人工处理");
                    else if (!kaProf.autoStartOnBoot) log("容器就绪 → 精准调配已关闭「启动后复用快登」，不自动拉起 QQ");
                    else log("容器就绪 → 来源=" + launchSource + "，当前无需重复拉起 QQ");
                }
            }
            int rc = proc.waitFor();
            log("容器退出 rc=" + rc);
        } catch (Throwable t) {
            log("!! boot 异常: " + t);
        } finally {
            running = false;
            proc = null;
            if (logw != null) logw.close();
        }
    }

    private void stopContainer() {
        InstalledRuntimeHost.stopAll();
        BindingControl.stopAll();
        BiliProtocolControl.stopAll();
        running = false;
        Process p = proc;
        if (p != null) { try { p.destroy(); } catch (Throwable ignored) {} }
        Process lp = loginProc;
        loginProc = null;
        if (lp != null) { try { lp.destroy(); } catch (Throwable ignored) {} }
        Process bp = botProc;
        botProc = null;
        if (bp != null) { try { bp.destroy(); } catch (Throwable ignored) {} }
    }

    // ------------------------------------------------------------- rootfs

    private static boolean isRootfsReady(File rootfs) {
        return com.whaleonebot.ui.RootfsLayout.isReady(rootfs);
    }

    private void extractAsset(String name, File dest, int mode) {
        try {
            if (dest.isFile() && dest.length() > 0) { chmod(dest, mode); return; }
            try (InputStream in = getAssets().open(name);
                 OutputStream out = new FileOutputStream(dest)) {
                byte[] buf = new byte[65536]; int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            }
            chmod(dest, mode);
            log("asset " + name + " -> " + dest);
        } catch (Throwable t) {
            log("!! 释放 " + name + " 失败: " + t);
        }
    }

    /** 与 extractAsset 相反：总是覆盖。登录脚本必须跟着 APK 版本走，不能让 rootfs 里的旧副本一直生效。 */
    private void extractAssetAlways(String name, File dest, int mode) {
        try {
            File p = dest.getParentFile();
            if (p != null && !p.isDirectory()) p.mkdirs();
            try (InputStream in = getAssets().open(name);
                 OutputStream out = new FileOutputStream(dest)) {
                byte[] buf = new byte[65536]; int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            }
            chmod(dest, mode);
            log("asset* " + name + " -> " + dest);
        } catch (Throwable t) {
            log("!! 覆盖释放 " + name + " 失败: " + t);
        }
    }

    private void extractAssetTree(String assetPath, File destDir, int mode) {
        try {
            String[] list = getAssets().list(assetPath);
            if (list == null || list.length == 0) {
                if ("qq-protocol/config/account.mjs".equals(assetPath) && destDir.isFile()) {
                    try {
                        byte[] raw = java.nio.file.Files.readAllBytes(destDir.toPath());
                        String existing = new String(raw, java.nio.charset.StandardCharsets.UTF_8);
                        if (!existing.contains("'10000'") && !existing.contains("\"10000\"")) {
                            log("asset skip placeholder over custom " + destDir);
                            return;
                        }
                    } catch (Throwable ignored) {}
                }
                extractAssetAlways(assetPath, destDir, mode);
                return;
            }
            mkdirs(destDir);
            for (String child : list) {
                if (child == null || child.isEmpty()) continue;
                extractAssetTree(assetPath + "/" + child, new File(destDir, child), mode);
            }
        } catch (Throwable t) {
            log("!! 同步目录 " + assetPath + " 失败: " + t);
        }
    }

    private static void chmod(File f, int mode) {
        try {
            new ProcessBuilder("/system/bin/chmod", Integer.toOctalString(mode), f.getAbsolutePath())
                    .start().waitFor();
        } catch (Throwable ignored) {}
    }

    private static void mkdirs(File... dirs) { for (File d : dirs) if (!d.isDirectory()) d.mkdirs(); }

    private static void touch(File f) {
        try {
            File p = f.getParentFile();
            if (p != null) p.mkdirs();
            new FileOutputStream(f).close();
        } catch (Throwable ignored) {}
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteRecursive(k);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    private static long pidOf(Process p) {
        try {
            Object v = Process.class.getMethod("pid").invoke(p);
            return v instanceof Long ? (Long) v : Long.parseLong(String.valueOf(v));
        } catch (Throwable t) {
            return -1;
        }
    }

    /**
     * [layer: environment] 设备身份伪造：每机稳定派生的 hostname / machine-id，外加一份假的 /proc/mounts。
     *
     * <p>起因（2026-11-26）：QQ 安全中心把容器判成「设备存在外挂或其他软件影响 QQ 正常使用」并强制下线，
     * 界面上设备名直接显示 **localhost** —— 那是 Android 内核的默认 hostname。容器跑在 proot 里，
     * {@code gethostname()} 走 syscall，改 /etc/hostname 无效，所以另配 {@code libwhale-device.so} 做 LD_PRELOAD 拦截；
     * 这里负责**生成那些能用文件覆盖的部分**（machine-id、假挂载表）以及派生一个稳定的设备名。
     *
     * <p>★ 取值规则：**同一台手机每次都一样**（否则每次登录都像新设备，更容易被风控），
     * **不同手机不同**（否则多台机器共用一个设备指纹会被关联）。种子里优先用 ANDROID_ID。
     */
    void ensureDeviceIdentity() {
        try {
            File files = svcFilesDir();
            File dir = new File(files, "rootfs/opt/whale/device");
            if (!dir.isDirectory() && !dir.mkdirs()) return;
            File hostFile = new File(dir, "hostname");
            File macFile = new File(dir, "mac");
            File midFile = new File(dir, "machine-id");
            File mountsFile = new File(dir, "mounts");
            String existingHost = hostFile.isFile() ? readFirstLine(hostFile) : "";
            boolean legacyTemplate = existingHost.startsWith("deb-arm64-") || existingHost.startsWith("deb-x64-");
            if (hostFile.isFile() && !legacyTemplate && macFile.isFile() && midFile.isFile() && mountsFile.isFile()) {
                syncEtcIdentity(files);
                return;
            }
            String seed = null;
            try {
                seed = android.provider.Settings.Secure.getString(getContentResolver(),
                        android.provider.Settings.Secure.ANDROID_ID);
            } catch (Throwable ignored) {}
            if (seed == null || seed.length() < 8) {
                seed = android.os.Build.FINGERPRINT + "|" + android.os.Build.SERIAL + "|" + files.getAbsolutePath();
            }
            String hs = deviceHash(seed, "whale-host-v2");
            String mid = deviceHash(seed, "whale-mid");
            String macHash = deviceHash(seed, "whale-mac-v1");
            String[] hostPool = new String[]{
                "thinkpad-x1", "ubuntu-workstation", "dell-optiplex", "debian-desktop",
                "matebook-pro", "rog-desktop", "hp-elitebook", "lenovo-yoga"
            };
            int poolIdx = Integer.parseInt(hs.substring(0, 2), 16) % hostPool.length;
            String naturalHost = hostPool[poolIdx] + "-" + hs.substring(2, 6);
            int b0 = (Integer.parseInt(macHash.substring(0, 2), 16) & 0xFE) | 0x02;
            String fixedMac = String.format(java.util.Locale.ROOT, "%02x:%s:%s:%s:%s:%s",
                    b0, macHash.substring(2, 4), macHash.substring(4, 6),
                    macHash.substring(6, 8), macHash.substring(8, 10), macHash.substring(10, 12));
            if (!hostFile.isFile() || legacyTemplate) {
                writeUtf8(hostFile, naturalHost + "\n");
            }
            if (!macFile.isFile()) {
                writeUtf8(macFile, fixedMac + "\n");
            }
            if (!midFile.isFile()) {
                writeUtf8(midFile, mid + "\n");
            }
            // ★ machine-id 必须落在 rootfs 的 /etc 下（那才是程序实际读的路径），device/ 里那份只是留档。
            File etcDir = new File(files, "rootfs/etc");
            if (etcDir.isDirectory() || etcDir.mkdirs()) {
                File realMid = new File(etcDir, "machine-id");
                if (!realMid.isFile()) writeUtf8(realMid, mid + "\n");
            }
            // Android 的根分区是 /dev/block/dm-N + erofs，桌面 Linux 是 /dev/sda1 + ext4。
            writeUtf8(mountsFile,
                      "sysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0\n"
                    + "proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0\n"
                    + "/dev/sda1 / ext4 rw,relatime,errors=remount-ro 0 0\n"
                    + "tmpfs /tmp tmpfs rw,nosuid,nodev 0 0\n");
            syncEtcIdentity(files);
            logLine("device identity: ready (host=" + fakeHostname(files) + " mac=" + fakeMac(files) + ")");
        } catch (Throwable t) { logLine("device identity FAIL: " + t); }
    }

    /** 读 ensureDeviceIdentity() 持久化的固定本地单播 MAC（防 Linux QQ NT GUID 随网络切换漂移）。 */
    static String fakeMac(File files) {
        try {
            File f = new File(files, "rootfs/opt/whale/device/mac");
            if (f.isFile()) {
                String s = readFirstLine(f);
                if (s.matches("[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}")) return s.toLowerCase(java.util.Locale.ROOT);
            }
        } catch (Throwable ignored) {}
        return "02:77:68:61:6c:65";
    }

    /** 读 ensureDeviceIdentity() 生成的设备名；没有就退回 debian（不阻塞启动）。 */
    static String fakeHostname(File files) {
        try {
            File f = new File(files, "rootfs/opt/whale/device/hostname");
            if (f.isFile()) {
                java.io.BufferedReader r = new java.io.BufferedReader(
                        new java.io.InputStreamReader(new java.io.FileInputStream(f), "UTF-8"));
                try { String s = r.readLine(); if (s != null && s.trim().length() > 0) return s.trim(); }
                finally { r.close(); }
            }
        } catch (Throwable ignored) {}
        return "debian";
    }

    /**
     * [layer: environment] 让 rootfs 里**能被文件读到的身份**与 LD_PRELOAD 劫出来的身份一致。
     *
     * <p>起因（2026-11-28）：{@code gethostname()} 被 {@code libwhale-device.so} 劫成
     * {@code deb-arm64-xxxxxxxx}，但 rootfs 的 {@code /etc/hostname} 一直是 Android 内核默认的
     * {@code localhost}、{@code /etc/hosts} 干脆**不存在** —— 任何「读文件 + 调 syscall」的交叉比对
     * 当场露馅；而 {@code localhost} 正是 2026-11-26 被 QQ 安全中心判「设备风险」时显示的那个名字。
     *
     * <p>本方法幂等：文件内容已经对了就一个字节都不写。{@code writeUtf8} 走 rename，新建文件会带上
     * 应用的 umask（0600），所以写完补一次 {@code setReadable(true,false)}，对齐 Debian 的 0644。
     */
    private void syncEtcIdentity(File files) {
        try {
            String host = fakeHostname(files);
            File etcDir = new File(files, "rootfs/etc");
            if (!etcDir.isDirectory() && !etcDir.mkdirs()) return;
            File etcHost = new File(etcDir, "hostname");
            if (!host.equals(readFirstLine(etcHost))) {
                writeUtf8(etcHost, host + "\n");
                logLine("etc identity: /etc/hostname -> " + host);
            }
            chmod644(etcHost);
            File etcHosts = new File(etcDir, "hosts");
            String cur = readText(etcHosts);
            if (cur == null || cur.indexOf("127.0.1.1\t" + host) < 0) {
                writeUtf8(etcHosts, "127.0.0.1\tlocalhost\n"
                                  + "127.0.1.1\t" + host + "\n"
                                  + "::1\t\tlocalhost ip6-localhost ip6-loopback\n");
                logLine("etc identity: /etc/hosts -> 127.0.1.1 " + host);
            }
            chmod644(etcHosts);
        } catch (Throwable t) { logLine("etc identity sync FAIL: " + t); }
    }

    /** 只放宽「其他用户可读」这一位，对齐 Debian 的 0644；不碰写/执行位。 */
    private static void chmod644(File f) {
        try { f.setReadable(true, false); } catch (Throwable ignored) {}
    }

    private static String readFirstLine(File f) {
        String s = readText(f);
        if (s == null) return "";
        int i = s.indexOf('\n');
        return (i < 0 ? s : s.substring(0, i)).trim();
    }

    private static String readText(File f) {
        if (!f.isFile()) return null;
        try {
            java.io.FileInputStream in = new java.io.FileInputStream(f);
            try {
                byte[] b = new byte[(int) f.length()];
                int off = 0;
                while (off < b.length) {
                    int n = in.read(b, off, b.length - off);
                    if (n <= 0) break;
                    off += n;
                }
                return new String(b, 0, off, "UTF-8");
            } finally { try { in.close(); } catch (Throwable ignored) {} }
        } catch (Throwable t) { return null; }
    }

    private static String deviceHash(String seed, String salt) {
        try {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest((salt + "|" + seed).getBytes("UTF-8"));
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < 16; i++) sb.append(String.format(java.util.Locale.ROOT, "%02x", d[i]));
            return sb.toString();
        } catch (Throwable t) { return "0123456789abcdef0123456789abcdef"; }
    }

    private static void writeUtf8(File f, String s) throws Exception {
        File tmp = new File(f.getParentFile(), f.getName() + ".next");
        java.io.FileOutputStream o = new java.io.FileOutputStream(tmp);
        try { o.write(s.getBytes("UTF-8")); } finally { try { o.close(); } catch (Throwable ignored) {} }
        if (!tmp.renameTo(f)) { f.delete(); if (!tmp.renameTo(f)) throw new java.io.IOException("rename failed: " + f); }
    }

    /** 容器的私有 files 目录（用 /data/data 而不是 /data/user/0，避免 tar 的 realpath 比较出错）。 */
    File svcFilesDir() {
        File direct = new File("/data/data/" + getPackageName() + "/files");
        return direct.isDirectory() ? direct : getFilesDir();
    }

    /**
     * 容器日志。
     *
     * <p>★ 2026-11-24：除了写 {@code files/logs/container.log}，**同时进 logcat**（tag {@code WhaleLog}）。
     * 原因：release 签名的并排测试包没有 {@code run-as}，私有目录里的日志等于读不到 ——
     * 「扫码不出码」这种问题就完全没法定位（只能猜）。以后排查一律 {@code adb logcat -s WhaleLog}。
     */
    void logLine(String s) {
        log(s);
        try { android.util.Log.i("WhaleLog", String.valueOf(s)); } catch (Throwable ignored) { }
    }

    private static String now() {
        return new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(new Date());
    }

    private void log(String s) {
        File f = logFile;
        if (f == null) return;
        String line = "[" + now() + "] " + s + "\n";
        try (java.io.FileOutputStream out = new java.io.FileOutputStream(f, true)) {
            out.write(line.getBytes("UTF-8"));
        } catch (Throwable ignored) {}
    }

    /** 直接在 Android 侧执行一条 shell 命令（不经过 proot），只给本地调试端点用。 */
    static String execHost(File files, String cmd) {
        try {
            ProcessBuilder pb = new ProcessBuilder("/system/bin/sh", "-c", cmd);
            pb.directory(files);
            pb.environment().put("PATH", "/system/bin:/system/xbin");
            pb.redirectErrorStream(true);
            Process p = pb.start();
            p.getOutputStream().close();
            BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream(), "UTF-8"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) {
                sb.append(line).append('\n');
                if (sb.length() > 200000) break;
            }
            p.waitFor();
            return sb.toString();
        } catch (Throwable t) {
            return "HOST_EXEC_FAIL " + t;
        }
    }

    /** 组装「在容器里跑一条命令」的进程：execInContainer / spawnInContainer 共用一份参数。 */
    synchronized ProcessBuilder installedBuilder(File files,File app,File state)throws Exception {
        File envRoot=com.whaleonebot.install.CoreInstaller.environmentForApp(files,app);
        File bin=new File(files,"bin"),ld=new File(files,"libexec/proot");mkdirs(bin,ld,new File(files,"tmp"),state);
        for(String n:new String[]{"proot","libtalloc.so.2","libandroid-shmem.so"})extractAsset(n,new File(bin,n),n.equals("proot")?0755:0644);
        for(String n:new String[]{"loader","loader32"})extractAsset("libexec/proot/"+n,new File(ld,n),0755);
        java.io.ByteArrayOutputStream buf=new java.io.ByteArrayOutputStream();try(InputStream in=getAssets().open("binding-host.mjs")){byte[] block=new byte[8192];int n;while((n=in.read(block))>0)buf.write(block,0,n);}byte[] bytes=buf.toByteArray();StringBuilder hex=new StringBuilder();for(byte v:java.security.MessageDigest.getInstance("SHA-256").digest(bytes))hex.append(String.format(Locale.ROOT,"%02x",v));
        File adapter=new File(files,"managed-adapters/"+hex),script=new File(adapter,"binding-host.mjs");mkdirs(adapter);if(!script.isFile()||!java.util.Arrays.equals(bytes,java.nio.file.Files.readAllBytes(script.toPath()))){File partial=File.createTempFile("script",".tmp",adapter);java.nio.file.Files.write(partial.toPath(),bytes);java.nio.file.Files.move(partial.toPath(),script.toPath(),java.nio.file.StandardCopyOption.ATOMIC_MOVE,java.nio.file.StandardCopyOption.REPLACE_EXISTING);}
        ProcessBuilder pb=containerBuilder(files,"exec /usr/bin/node /opt/whale/host-adapter/binding-host.mjs");List<String> args=pb.command();int at=args.indexOf("-r");args.set(at+1,envRoot.getCanonicalPath());args.addAll(at,Arrays.asList("-b",app.getCanonicalPath()+":/opt/whale/instance-app","-b",state.getCanonicalPath()+":/opt/whale/instance-state","-b",adapter.getCanonicalPath()+":/opt/whale/host-adapter"));return pb;
    }
    static ProcessBuilder containerBuilder(File files, String cmd) {
        File bin = new File(files, "bin");
        File rootfs = new File(files, "rootfs");
        File tmp = new File(files, "tmp");
        List<String> c = new ArrayList<>();
        c.add(new File(bin, "proot").getAbsolutePath());
        c.add("--root-id"); c.add("--cwd=/root"); c.add("-L");
        c.add("--link2symlink"); c.add("--sysvipc"); c.add("--kill-on-exit");
        c.add("--kernel-release=6.1.0-28-arm64");
        c.add("-b"); c.add("/dev"); c.add("-b"); c.add("/proc"); c.add("-b"); c.add("/sys");
        // ★ 2026-11-26 实测：`-b 假文件:/proc/mounts` **不生效**（procfs 是内核特例，bind 被绕过，
        //   读到的仍是 /dev/block/dm-9 erofs）。而 QQ 是即时通讯，不枚举磁盘，这个字段优先级最低 ——
        //   先不做，等真有证据说它被采集再想办法（改内核参数或 proot 源码，成本高一个量级）。
        c.add("-r"); c.add(rootfs.getAbsolutePath());
        c.add("/bin/bash"); c.add("-lc");
        c.add("export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin;"
                + " export HOME=/root; export LANG=C.UTF-8; " + cmd);
        ProcessBuilder pb = new ProcessBuilder(c);
        pb.environment().put("LD_LIBRARY_PATH", bin.getAbsolutePath());
        // ★ 绝不要在这里设 LD_PRELOAD：这个环境是给 Android 侧（bionic）的 proot 进程用的，
        //   塞一个 glibc 的 libgnutls 进去会让 proot 自己起不来
        //   （实测：CANNOT LINK EXECUTABLE "bin/proot": library ".../libgnutls.so.30" not found）。
        //   gnutls 必须在「容器内」给 node 预加载 —— 见 ACTION_LOGIN 里那条命令。
        pb.environment().put("PROOT_TMP_DIR", tmp.getAbsolutePath());
        pb.environment().put("PROOT_NO_SECCOMP", "1");
        pb.environment().put("PROOT_LOADER", new File(new File(files, "libexec/proot"), "loader").getAbsolutePath());
        pb.redirectErrorStream(true);
        return pb;
    }

    /**
     * 从 Android 侧按 /proc 精确清理上一代的 bot / agent 进程。
     * ★ 为什么必须在 Java 侧做：容器里的 proot 子进程不会随 App 重启而消失，
     *   而在容器里 `pkill -f` 又会因为「同一行命令里就含该字符串」把自己打死；
     *   这里读 /proc/<pid>/cmdline 逐个比对，全是本 App uid 的进程，直接 killProcess 即可。
     */
    private String currentApkStamp() {
        try {
            android.content.pm.PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            return pi.versionCode + "-" + pi.lastUpdateTime;
        } catch (Throwable ignored) {
            return "";
        }
    }

    /**
     * 出码兜底守护线程：request_qr 是一次性指令，若它被「正在退出的那一代」消费掉，
     * 新起来的那一代就没有待办请求，界面会永远拿不到二维码（298 轮现场）。
     * 这里每 12 秒看一次产物，最多补发 3 次；一旦 qr.png / qr.url 出现就停手。
     * ★ 幂等：多按一次「刷新二维码」只会重发同一条指令，不会产生副作用。
     */
    private void startQrRetryDaemon(final File qqStateDir) {
        if (qrRetryRunning) return;
        qrRetryRunning = true;
        final Context svc = getApplicationContext();
        new Thread(() -> {
            try {
                for (int i = 1; i <= 3; i++) {
                    try { Thread.sleep(12_000L); } catch (InterruptedException e) { Thread.currentThread().interrupt(); return; }
                    File png = new File(qqStateDir, "qr.png");
                    File url = new File(qqStateDir, "qr.url");
                    if ((png.isFile() && png.length() > 0L) || (url.isFile() && url.length() > 0L)) {
                        logLine("QR_RETRY: 已出码（第 " + i + " 次检查），停手");
                        return;
                    }
                    // 若用户已通过扫码/快登/账密上线或正在账密验证，立即停止补发 request_qr，避免登录后仍连发多余请求
                    try {
                        com.whaleonebot.ui.QqAuthState auth = com.whaleonebot.ui.QqAuthState.parseBotJson(
                                readBotStateJson(svc.getFilesDir()));
                        if (auth.isOnline()
                                || "pwd-logging-in".equals(auth.phase)
                                || "verify-required".equals(auth.phase)
                                || "quick-login".equals(auth.phase)) {
                            logLine("QR_RETRY: 当前阶段为 " + auth.phase + "（已在线或已切账密/验证），停止补发 request_qr");
                            return;
                        }
                    } catch (Throwable ignored) {}
                    if (!botRunning()) {
                        logLine("QR_RETRY: 机器人进程不在跑，停止补发（等「打开 QQ」）");
                        return;
                    }
                    try {
                        sendBotCommand(svc, new org.json.JSONObject()
                                .put("action", "request_qr").put("at", System.currentTimeMillis()));
                        logLine("QR_RETRY: 第 " + i + " 次补发 request_qr（仍无 qr.png）");
                    } catch (Throwable ignored) {}
                }
                logLine("QR_RETRY: 3 次补发后仍未出码，停手等人工");
            } finally {
                qrRetryRunning = false;
            }
        }, "whale-qr-retry").start();
    }

    private static void waitStaleClear(long maxWaitMs) {
        long deadline = System.currentTimeMillis() + maxWaitMs;
        while (System.currentTimeMillis() < deadline) {
            if (!hasStaleBotOrAgent()) return;
            try { Thread.sleep(60L); } catch (InterruptedException e) { Thread.currentThread().interrupt(); return; }
        }
        purgeStale();
    }

    /**
     * /proc 里是否真有**在跑的机器人主进程**（container-bot.mjs，排除派生 worker）。
     * ★ 为什么需要它：`bot.json` 的 mtime 只在「没人写它」时才过期，而装包/force-stop 之后
     *   bot.json 往往是**临死前刚写的**（mtime 新鲜）⇒ 单看 mtime 会误判成"机器人在跑"，
     *   机器人于是永远不被拉起（2026-11-29 20:25 现场）。进程表才是唯一的客观事实。
     */
    private static boolean hasLiveBotProcess() {
        File[] all = new File("/proc").listFiles();
        if (all == null) return false;
        int self = android.os.Process.myPid();
        for (File dir : all) {
            String name = dir.getName();
            if (name.isEmpty() || !Character.isDigit(name.charAt(0))) continue;
            int pid;
            try { pid = Integer.parseInt(name); } catch (Throwable t) { continue; }
            if (pid == self) continue;
            try (java.io.FileInputStream in = new java.io.FileInputStream(new File(dir, "cmdline"))) {
                byte[] b = new byte[1024];
                int n = in.read(b);
                if (n <= 0) continue;
                String cmd = new String(b, 0, n, "UTF-8").replace('\0', ' ');
                if (!cmd.contains("--whale-binding-worker") && !cmd.contains("--whale-health-writer")
                        && cmd.contains("container-bot.mjs")) {
                    return true;
                }
            } catch (Throwable ignored) {}
        }
        return false;
    }

    private static boolean hasStaleBotOrAgent() {
        File[] all = new File("/proc").listFiles();
        if (all == null) return false;
        int self = android.os.Process.myPid();
        for (File dir : all) {
            String name = dir.getName();
            if (name.isEmpty() || !Character.isDigit(name.charAt(0))) continue;
            int pid;
            try { pid = Integer.parseInt(name); } catch (Throwable t) { continue; }
            if (pid == self) continue;
            try (java.io.FileInputStream in = new java.io.FileInputStream(new File(dir, "cmdline"))) {
                byte[] b = new byte[1024];
                int n = in.read(b);
                if (n <= 0) continue;
                String cmd = new String(b, 0, n, "UTF-8").replace('\0', ' ');
                // ★ D290：健康事件落盘 worker（--whale-health-writer）同样是「合法常驻子进程」，不能当 stale 清掉。
                //   它的命令行由父进程 container-bot.mjs 派生，若只排除 --whale-binding-worker，
                //   每次 purge 都会把它连同父进程一起 kill（rc=137 事故链的一环）。
                if (!cmd.contains("--whale-binding-worker") && !cmd.contains("--whale-health-writer")
                        && (cmd.contains("container-bot.mjs") || cmd.contains("agent-app/src/server.js"))) {
                    return true;
                }
            } catch (Throwable ignored) {}
        }
        return false;
    }

    /** procPid 是否是 childPid 的祖先（proot → bash → node）。最多上溯 8 层，绝不死循环。 */
    private static boolean isAncestorOf(int procPid, int childPid) {
        int cur = childPid;
        for (int i = 0; i < 8 && cur > 1; i++) {
            int ppid = readPpid(cur);
            if (ppid <= 0) return false;
            if (ppid == procPid) return true;
            cur = ppid;
        }
        return false;
    }

    /** 读 /proc/&lt;pid&gt;/stat 的 ppid。失败返回 -1，调用方据此放弃判断。 */
    private static int readPpid(int pid) {
        try {
            byte[] b = new byte[512];
            int n;
            try (java.io.FileInputStream in = new java.io.FileInputStream(new File("/proc/" + pid + "/stat"))) {
                n = in.read(b);
            }
            if (n <= 0) return -1;
            String s = new String(b, 0, n, "UTF-8");
            int rp = s.lastIndexOf(')');
            if (rp < 0) return -1;
            String[] parts = s.substring(rp + 2).trim().split("\\s+");
            return parts.length >= 2 ? Integer.parseInt(parts[1]) : -1;
        } catch (Throwable t) { return -1; }
    }

    static int purgeStale() {
        int killed = 0;
        File[] all = new File("/proc").listFiles();
        if (all == null) return 0;
        int self = android.os.Process.myPid();
        for (File dir : all) {
            String name = dir.getName();
            if (name.isEmpty() || !Character.isDigit(name.charAt(0))) continue;
            int pid;
            try { pid = Integer.parseInt(name); } catch (Throwable t) { continue; }
            if (pid == self) continue;
            String cmd;
            try {
                byte[] b = new byte[4096];
                try (java.io.FileInputStream in = new java.io.FileInputStream(new File(dir, "cmdline"))) {
                    int n = in.read(b);
                    if (n <= 0) continue;
                    cmd = new String(b, 0, n, "UTF-8").replace('\0', ' ');
                }
            } catch (Throwable t) { continue; }
            // ★ D290：与 hasStaleBotOrAgent 保持同一份排除清单（--whale-binding-worker + --whale-health-writer）。
            //   两份清单必须同步改，否则「判定没有 stale」与「实际 kill 名单」会分裂。
            if (!cmd.contains("--whale-binding-worker") && !cmd.contains("--whale-health-writer")
                    && (cmd.contains("container-bot.mjs") || cmd.contains("agent-app/src/server.js"))) {
                // ★ 2026-11-29 修复「点启动/获取二维码时 bot 被自己杀掉」：
                //   purgeStale() 原来按 cmdline 全文认人，连**正在跑的那一代**也会被杀（现场 rc=137）。
                //   现在排除本次句柄持有的 pid 及其 proot 祖先，只清真正的上一代残留。
                Process cur = botProc;
                if (cur != null && cur.isAlive()) {
                    int curPid = (int) pidOf(cur);
                    if (curPid > 0 && (pid == curPid || isAncestorOf(pid, curPid))) continue;
                }
                try { android.os.Process.killProcess(pid); killed++; } catch (Throwable ignored) {}
            }
        }
        return killed;
    }

    /**
     * 在容器里「长期」跑一条命令，并返回进程句柄。
     * 必须由调用方持有这个进程：proot 带 --kill-on-exit，一旦这个 proot 退出，
     * 它在容器里拉起的子进程会被一起带走 —— 所以登录进程不能靠 `nohup ... &` 起，
     * 那样 proot 一退出 node 就没了（实测：connect returned 之后进程直接消失，永远等不到 login-connected）。
     */
    static Process spawnInContainer(File files, String cmd) throws java.io.IOException {
        return containerBuilder(files, cmd).start();
    }

    /**
     * 同 spawnInContainer，但把子进程的 stdout/stderr 直接定向到文件。
     * ★ 这样 Java 侧根本不持有管道：QQ 原生层那句「BuglyManager fatalHandler signo: 13」(SIGPIPE)
     *   就是因为往一个没人读/已关闭的管道写而把整个 node 打死的。
     */
    static Process spawnInContainerTo(File files, String cmd, File out) throws java.io.IOException {
        ProcessBuilder pb = containerBuilder(files, cmd);
        pb.redirectErrorStream(true);
        pb.redirectOutput(ProcessBuilder.Redirect.appendTo(out));
        return pb.start();
    }

    /** 在容器里执行一条命令并返回输出（供本地调试端点 /exec 用）。 */
    /** 对外（ui 包）暴露同一个入口：QQ 客户端解包要用，语义与内部完全一致。 */
  public static String execInContainerPublic(File files, String cmd) { return execInContainer(files, cmd); }

  static String execInContainer(File files, String cmd) {
        try {
            ProcessBuilder pb = containerBuilder(files, cmd);
            Process p = pb.start();
            p.getOutputStream().close();
            BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream(), "UTF-8"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) {
                sb.append(line).append('\n');
                if (sb.length() > 200000) break;
            }
            p.waitFor();
            return sb.toString();
        } catch (Throwable t) {
            return "EXEC_FAIL " + t;
        }
    }

    /**
     * 把「容器骨架能不能用」写成一个小组状态文件，供启动页显示。
     *
     * <p>为什么要有它：新用户装完 APK 点启动，如果缺 1.2GB 的 rootfs，界面只会一直显示「未运行」，
     * 真实原因只躺在 bot.log 里。写一个 {ready, reason} 让面板能直接说清楚缺什么。
     */
    private void writeRootfsState(boolean ready, String reason) {
        File f = new File(svcFilesDir(), "rootfs-state.json");
        String json = "{\"ready\":" + ready + ",\"reason\":\"" + (reason == null ? "" : reason.replace("\"", "'"))
                + "\",\"at\":" + System.currentTimeMillis() + "}";
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(json.getBytes("UTF-8"));
        } catch (Throwable ignored) {
            // 写不进去不影响启动
        }
    }

}
