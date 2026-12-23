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

import com.whaleonebot.ui.QqAuthState;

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
    /** Q1 彻底拆树：独立托管内置机器人核心（agent-app）与手机端本地模型网关（41929）。 */
    public static final String ACTION_START_AGENT = "com.whaleonebot.START_AGENT";
    public static final String ACTION_STOP_AGENT = "com.whaleonebot.STOP_AGENT";
    public static final String ACTION_START_GATEWAY = "com.whaleonebot.START_GATEWAY";
    public static final String ACTION_STOP_GATEWAY = "com.whaleonebot.STOP_GATEWAY";
    private static final String CHANNEL = "whale-container";
    private static final String ALERT_CHANNEL = "whale-qq-alert";
    private static final int ALERT_NOTIFY_ID = 2027;

    private static volatile boolean running = false;
    private static volatile Process proc = null;
    private static volatile long containerPid = -1;
    /** 容器里正在跑的登录进程（已合流至 container-bot.mjs，保留字段防旧调用崩）。 */
    private static volatile Process loginProc = null;
    /** 容器里正在跑的 QQ 协议端进程（独立于内置机器人核心）。 */
    private static volatile Process botProc = null;
    /** Q1 独立托管的主机器人核心进程（input/agent-app/src/server.js --whale-standalone-agent），零受 QQ 启停/踢号影响。 */
    private static volatile Process agentProc = null;
    private static volatile boolean agentStopRequested = false;
    private static final Object AGENT_START_LOCK = new Object();
    /** Q11 手机端独立 OpenAI 兼容本地/局域网模型网关进程（默认 41929）。 */
    private static volatile Process gatewayProc = null;
    private static final Object GATEWAY_LOCK = new Object();
    /** Q13 多开纯本体机器人（0 平台独立核心）进程表：botId -> Process。 */
    private static final java.util.concurrent.ConcurrentHashMap<String, Process> extraAgentProcs =
            new java.util.concurrent.ConcurrentHashMap<>();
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
    /** System recovery must never become an explicit QQ request. */
    private volatile boolean recovering;
    private boolean foregroundReady;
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
    private static final String MANUAL_QR_FILE = "manual-qr.json";
    private static final String EXTRA_MANUAL_QR = "manualQr";
    private static final String EXTRA_QUICK_ID = "manualQuickId";
    private final java.util.concurrent.atomic.AtomicReference<String> pendingQuickBoot = new java.util.concurrent.atomic.AtomicReference<>();
    private static long lastQuickClick;
    private static final String EXTRA_FORCE_QR = "forceQr";
    private static final long MANUAL_QR_WINDOW_MS = 115_000L;
    private static final int MANUAL_QR_HANDOFF_EXIT = 43;
    private static PrintWriter logw = null;
    /** 日志文件（每次追加都重开，避免持有已关闭的 writer 导致整段日志悄悄丢失）。 */
    private static volatile File logFile = null;
    private PowerManager.WakeLock wakeLock = null;
    private WifiManager.WifiLock wifiLock = null;
    /** P1-2：每 9 分钟自动续租 PARTIAL_WAKE_LOCK（防国产 ROM 静默没收无超时长锁）。 */
    private java.util.Timer wakeLockRenewTimer = null;
    /** P1-3：内核 flock/fcntl 单实例锁（进程异常退出由内核自动释放，绝不留脏锁）。 */
    private ShellRuntimeGuards.InstanceLock serviceInstanceLock = null;
    private static final long WAKE_LOCK_LEASE_MS = 10L * 60L * 1000L;
    private static final long WAKE_LOCK_RENEW_PERIOD_MS = 9L * 60L * 1000L;
    private static final long CONTAINER_LOG_MAX_BYTES = 4L * 1024L * 1024L;
    private Thread worker;
    private volatile Thread cancelledBoot;
    private volatile boolean agentContainerReady;
    private HttpStatusServer http;

    public static boolean isRunning() { return running; }
    public static long containerPid() { return containerPid; }
    public static boolean isAgentRunning() {
        Process p = agentProc;
        return p != null && p.isAlive();
    }
    public static boolean isMobileGatewayRunning() {
        Process p = gatewayProc;
        return p != null && p.isAlive();
    }
    public static boolean isExtraBotAgentRunning(String botId) {
        if (botId == null || botId.isEmpty()) return false;
        Process p = extraAgentProcs.get(botId);
        return p != null && p.isAlive();
    }

    public static void startAgent(Context c) {
        if (c == null) return;
        BackgroundPolicy.userStart(c);
        BackgroundPolicy.setStopped(BackgroundPolicy.agentKey(c), false);
        agentStopRequested = false;
        Intent i = new Intent(c, ContainerService.class).setAction(ACTION_START_AGENT);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }

    public static void stopAgent(Context c) {
        if (c != null) {
            BackgroundPolicy.prefs(c);
            BackgroundPolicy.setStopped(BackgroundPolicy.agentKey(c), true);
        }
        agentStopRequested = true;
        Process p = agentProc;
        agentProc = null;
        if (p != null) { try { p.destroy(); } catch (Throwable ignored) {} }
        if (c != null) {
            try {
                c.startService(new Intent(c, ContainerService.class).setAction(ACTION_STOP_AGENT));
            } catch (Throwable ignored) {}
        }
    }

    public static void restartAgent(Context c) {
        if (c == null) return;
        new Thread(() -> {
            Process p = agentProc;
            agentProc = null;
            if (p != null) { try { p.destroy(); } catch (Throwable ignored) {} }
            try { Thread.sleep(500L); } catch (InterruptedException ignored) {}
            startAgent(c);
        }, "whale-restart-agent").start();
    }

    public static void startMobileGateway(Context c) {
        if (c == null) return;
        Intent i = new Intent(c, ContainerService.class).setAction(ACTION_START_GATEWAY);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }

    public static void stopMobileGateway(Context c) {
        Process p = gatewayProc;
        gatewayProc = null;
        if (p != null) { try { p.destroy(); } catch (Throwable ignored) {} }
        if (c != null) {
            try {
                c.startService(new Intent(c, ContainerService.class).setAction(ACTION_STOP_GATEWAY));
            } catch (Throwable ignored) {}
        }
    }

    /** Q13：为 0 平台纯本体多开机器人独立启动核心进程（无需 QQ/B 站 binding 绑定）。 */
    public static void startExtraBotAgent(final Context c, final String botId, final String coreId, final int port) {
        if (c == null || botId == null || botId.isEmpty() || port <= 0) return;
        BackgroundPolicy.prefs(c).edit().putBoolean("extra." + botId, true).apply();
        if (!running) {
            Context app = c.getApplicationContext();
            pendingExtras.put(botId, () -> launchExtra(app, botId, coreId, port));
            start(c);
            return;
        }
        launchExtra(c, botId, coreId, port);
    }

    private static final java.util.concurrent.ConcurrentHashMap<String, Runnable> pendingExtras = new java.util.concurrent.ConcurrentHashMap<>();
    boolean canResumeWorkers() {
        return running && agentContainerReady && cancelledBoot != worker && !BackgroundPolicy.stopped(this);
    }
    void restoreExtra(String botId, String coreId) {
        if (recovering && canResumeWorkers()) launchExtra(this, botId, coreId, 41930 + Math.abs(botId.hashCode() % 400));
    }

    private static void launchExtra(final Context c, final String botId, final String coreId, final int port) {
        if (!botId.matches("[a-zA-Z0-9_-]{1,64}") || (coreId != null && !coreId.matches("[a-zA-Z0-9_-]{0,64}"))) return;
        final File files = c.getApplicationContext().getFilesDir();
        new Thread(() -> {
            Process prev = extraAgentProcs.get(botId);
            if (prev != null && prev.isAlive()) return;
            try {
                String safeCore = (coreId != null && !coreId.isEmpty()) ? coreId : botId;
                File dataDir = new File(files, "rootfs/opt/whale/instance-data/" + safeCore);
                mkdirs(dataDir);
                File cfgFile = new File(dataDir, "config.json");
                org.json.JSONObject cfg = cfgFile.isFile()
                        ? new org.json.JSONObject(new String(java.nio.file.Files.readAllBytes(cfgFile.toPath()), java.nio.charset.StandardCharsets.UTF_8))
                        : new org.json.JSONObject();
                org.json.JSONObject srv = cfg.optJSONObject("server");
                if (srv == null) srv = new org.json.JSONObject();
                srv.put("host", "127.0.0.1");
                srv.put("port", port);
                cfg.put("server", srv);
                org.json.JSONObject ob = cfg.optJSONObject("onebot");
                if (ob == null) ob = new org.json.JSONObject();
                if (!ob.has("enabled")) ob.put("enabled", false);
                cfg.put("onebot", ob);
                java.nio.file.Files.write(cfgFile.toPath(), (cfg.toString(2) + "\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));

                File logOut = new File(dataDir, "agent.log");
                String cmd = "cd /input/agent-app"
                        + " && QQ_AGENT_DATA_DIR=/opt/whale/instance-data/" + safeCore
                        + " WHALE_BOT_ID=" + botId
                        + " WHALE_CORE_ID=" + safeCore
                        + " exec node /input/agent-app/src/server.js --whale-standalone-agent --whale-bot-id=" + botId;
                Process np = spawnInContainerTo(files, cmd, logOut);
                if (extraAgentProcs.putIfAbsent(botId, np) != null) { np.destroy(); return; }
                if (!running || !BackgroundPolicy.prefs(c).getBoolean("extra." + botId, false)) np.destroy();
                np.waitFor();
                extraAgentProcs.remove(botId, np);
            } catch (Throwable t) {
                android.util.Log.w("WhaleLog", "EXTRA_AGENT(" + botId + ") FAIL: " + t);
            }
        }, "whale-extra-agent-" + botId).start();
    }

    public static void stopExtraBotAgent(String botId) {
        if (botId == null || botId.isEmpty()) return;
        BackgroundPolicy.forgetExtra(botId);
        pendingExtras.remove(botId);
        Process p = extraAgentProcs.remove(botId);
        if (p != null) { try { p.destroy(); } catch (Throwable ignored) {} }
    }

    public static void start(Context c) { start(c, "user"); }

    public static void start(Context c, String source) {
        if ("user".equals(source)) BackgroundPolicy.userStart(c);
        Intent i = new Intent(c, ContainerService.class)
                .setAction(ACTION_START)
                .putExtra(EXTRA_LAUNCH_SOURCE, source);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }

    public static void stop(Context c) {
        BackgroundPolicy.stop(c);
        new File(c.getFilesDir(), "rootfs/opt/whale/qq-state/manual-quick.json").delete();
        pendingUserStartQq = false;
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
        public final ProtocolRead protocolRead;

        HealthEvent(long tsWall, long seq, String code, String fp, String kind,
                    String evidence, String evidenceRef, String unknown, String reasonClass,
                    String decision, String ruleId, long threshold, long actual,
                    String bootId, String detail, ProtocolRead protocolRead) {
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
            this.protocolRead = protocolRead;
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
                        s(o, "detail"),
                        ProtocolRead.from(o));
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

    /** 只投影协议读取事件的已知标签和数值，不把 snapshot、地址或正文交给视图。 */
    public static final class ProtocolRead {
        public final String action;
        public final String stage;
        public final String codes;

        private ProtocolRead(String action, String stage, String codes) {
            this.action = action;
            this.stage = stage;
            this.codes = codes;
        }

        static ProtocolRead from(org.json.JSONObject event) {
            boolean forward = "FORWARD_READ_RESULT".equals(event.opt("code"));
            if (!forward && !"MEDIA_READ_RESULT".equals(event.opt("code"))) return null;
            if (!"observed".equals(event.opt("evidence")) || !"result".equals(event.opt("kind"))
                    || !"local.protocol".equals(event.opt("source")) || !"qq_chat".equals(event.opt("domain"))) return null;
            org.json.JSONObject snap = event.optJSONObject("snapshot");
            if (snap == null) return null;
            String action;
            if (forward && "get_forward_msg".equals(snap.opt("action"))) action = "合并转发";
            else if (!forward && "get_message_images".equals(snap.opt("action"))) action = "图片";
            else if (!forward && "get_message_videos".equals(snap.opt("action"))) action = "视频";
            else return null;
            String stage = stageLabel(forward, snap.optString("stage", ""));
            if (stage == null) return null;
            Object ret = snap.opt("retcode");
            if (!integerInRange(ret, 0, 9999)) return null;
            String codes = "协议返回 " + ret;
            Object nativeResult = snap.opt("nativeResult");
            if (integerInRange(nativeResult, -999999999, 999999999)) {
                codes += " · 原生码 " + nativeResult;
                if (forward && ((Number) nativeResult).intValue() == 5) codes += "（原因未知）";
            }
            return new ProtocolRead(action, stage, codes);
        }

        private static boolean integerInRange(Object value, int min, int max) {
            if (!(value instanceof Integer || value instanceof Long)) return false;
            long n = ((Number) value).longValue();
            return n >= min && n <= max;
        }

        private static String stageLabel(boolean forward, String stage) {
            if (forward) {
                switch (stage) {
                    case "forwardNodes": return "已返回节点";
                    case "forwardEmpty": return "节点列表为空";
                    case "forwardMalformed": return "返回格式异常";
                    case "forwardOuterRejected": return "外层读取被拒绝";
                    case "forwardInnerRejected": return "内层读取被拒绝";
                    case "forwardMissing": return "未找到转发引用";
                    case "forwardNested": return "不支持嵌套转发";
                    case "forwardUnsupported": return "不支持此类转发内容";
                    case "forwardTimeout": return "读取超时";
                    case "forwardUnavailable": return "转发记录不可用";
                    default: return null;
                }
            }
            switch (stage) {
                case "indexMiss": return "未命中消息索引";
                case "mediaIndexChanged": return "读取中索引切换";
                case "readbackUnverified": return "未能核实回读消息";
                case "noVideo": return "未找到视频";
                case "transferFailed": return "视频传输失败";
                case "mediaTimeout": return "读取超时";
                case "mediaCancelled": return "读取中止或上下文变化";
                case "mediaRejected": return "读取请求未成功";
                case "mediaEmpty": return "未返回媒体条目";
                case "mediaInline": return "已返回内嵌数据";
                case "mediaPath": return "已返回文件路径";
                case "mediaLink": return "已返回链接";
                case "mediaNoLocator": return "未返回可识别的媒体地址";
                case "mediaMixed": return "返回了多种媒体形式";
                default: return null;
            }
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
            boolean cold = offset < 0L;
            if (cold) {
                // 冷启动从末尾三个窗口开始，仍用四轮总预算。留一轮给跨窗的半行，
                // 仅首窗可能从 UTF-8 行中间起读。后续增量刷新不重扫旧事件。
                offset = Math.max(0L, len - HEALTH_READ_CHUNK * (HEALTH_READ_ROUNDS - 1));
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
                readWindow(f, from, len, cold && round == 0 && from > 0L);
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
                    .setVisibility(Notification.VISIBILITY_PRIVATE)
                    .setPublicVersion(new Notification.Builder(ctx, ALERT_CHANNEL)
                            .setSmallIcon(android.R.drawable.stat_sys_warning)
                            .setContentTitle("WhaleOneBot").setContentText("有新的服务提醒").build())
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .build();
            nm.notify(ALERT_NOTIFY_ID + Math.abs((plat + "|" + (peerId == null ? "" : peerId)).hashCode() % 200), n);
        } catch (Throwable ignored) {}
    }

    /** 在容器里按需请求一张二维码，不另起登录助手抢同一份登录状态。 */
    public static void startLogin(Context c) { startLogin(c, false); }

    public static void startLogin(Context c, boolean force) {
        Intent i = new Intent(c, ContainerService.class).setAction(ACTION_LOGIN).putExtra(EXTRA_FORCE_QR, force);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }

    public static void refreshQr(Context c) { startLogin(c); }

    /** 起机器人（幂等：已在跑就什么也不做）。 */
    public static void startBot(Context c) { startQqOnly(c); }

    private static void startBot(Context c, boolean manualQr) {
        startBot(c, manualQr, null);
    }

    private static void startBot(Context c, boolean manualQr, String quickId) {
        Intent i = new Intent(c, ContainerService.class).setAction(ACTION_BOT).putExtra(EXTRA_MANUAL_QR, manualQr);
        if (quickId != null) i.putExtra(EXTRA_QUICK_ID, quickId);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }

    /** Each click has one durable opaque ID, read only by the real QQ worker for this state directory. */
    private static String publishManualLogin(File stateDir, boolean force, String kind) throws Exception {
        mkdirs(stateDir);
        final String id = java.util.UUID.randomUUID().toString();
        File tmp = new File(stateDir, ".manual-" + kind + "-" + id);
        try {
            byte[] data = new org.json.JSONObject().put("id", id).put("at", System.currentTimeMillis())
                    .put("force", force).toString().getBytes(java.nio.charset.StandardCharsets.UTF_8);
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(data);
                out.getFD().sync();
            }
            java.nio.file.Files.move(tmp.toPath(), new File(stateDir, "manual-" + kind + ".json").toPath(),
                    java.nio.file.StandardCopyOption.ATOMIC_MOVE, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        } finally { tmp.delete(); }
        return id;
    }

    /** 用户显式点击「免扫码登录」：一次一个持久请求，不经通用命令通道，不自动重试。 */
    public static String startQuickLogin(Context c) {
        return requestQuickLogin(c).message;
    }

    /** A persisted click is not a native login acknowledgement. */
    public static final class QuickLoginResult {
        public final String intentId, status, message;
        private QuickLoginResult(String id, String state, String text) {
            intentId = id; status = state; message = text;
        }
        private static QuickLoginResult busy(String text) { return new QuickLoginResult("", "busy", text); }
    }

    public static synchronized QuickLoginResult requestQuickLogin(Context c) {
        File files = c.getFilesDir();
        File qq = new File(files, "rootfs/opt/whale/qq-state");
        long now = android.os.SystemClock.elapsedRealtime();
        if (lastQuickClick > 0 && now - lastQuickClick < 2000) return QuickLoginResult.busy("已收到上一次点击，请等待结果。");
        if (canHandOffManualQr(files)) return QuickLoginResult.busy("有待处理的二维码请求，本次未发起快登。");
        boolean live = botRunning();
        if (live) {
            QqAuthState st = QqAuthState.parseBotJson(readBotStateJson(files), botStateAgeMs(files));
            if (st.isOnline()) return QuickLoginResult.busy("QQ 已在线，无需登录。");
            if ("quick-login".equals(st.phase)) return QuickLoginResult.busy("快登结果尚未确认，未重复提交。");
            if ("stopping".equals(st.phase) || (st.hasConfirmedSessionEnd() && !st.hasQuickOutcome() && !st.restoredPrompt()))
                return QuickLoginResult.busy("上一段正在结束，请等进程停止后再点免扫码登录。");
            if (!st.uin.isEmpty() || st.isSessionInitializing()) return QuickLoginResult.busy("已有 QQ 会话，请先核对当前连接，未发起快登。");
            if ("requesting-qr".equals(st.phase) || "qr-ready".equals(st.phase) || "scanned".equals(st.phase))
                return QuickLoginResult.busy("扫码流程进行中，未同时提交快登。");
        }
        final String id;
        try {
            id = publishManualLogin(qq, false, "quick");
        } catch (Exception e) {
            android.util.Log.w("WhaleLog", "manual quick-login intent not persisted; no login attempted");
            return new QuickLoginResult("", "save_failed", "本机未能保存请求，未发起免扫码登录。");
        }
        lastQuickClick = now;
        try {
            setBotStopRequested(c, false);
            if (!running) start(c);
            if (!live) startBot(c, false, id);
            return new QuickLoginResult(id, "saved", "免扫码请求已保存，等待 QQ 处理。不会自动重试。");
        } catch (RuntimeException e) {
            return new QuickLoginResult(id, "start_unconfirmed", "请求已保存，但启动未确认。请核对 QQ 状态。");
        }
    }

    private void dispatchPendingQuickBoot() {
        String id = pendingQuickBoot.getAndSet(null);
        if (id != null && canResumeWorkers() && !botStopRequested && isPendingLogin(svcFilesDir(), "quick", id))
            startBot(this, false, id);
    }

    private static boolean canHandOffManualQr(File files) {
        return isPendingLogin(files, "qr", null);
    }

    private static boolean isPendingLogin(File files, String kind, String expectedId) {
        File stateDir = new File(files, "rootfs/opt/whale/qq-state");
        File request = new File(stateDir, "qr".equals(kind) ? MANUAL_QR_FILE : "manual-quick.json");
        if (!request.isFile() || request.length() > 1024L) return false;
        try {
            org.json.JSONObject data = new org.json.JSONObject(new String(java.nio.file.Files.readAllBytes(request.toPath()),
                    java.nio.charset.StandardCharsets.UTF_8));
            String id = data.optString("id", "");
            long at = data.optLong("at", 0L);
            long now = System.currentTimeMillis();
            if (!id.matches("[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}")
                    || at <= 0 || at > now || now - at > MANUAL_QR_WINDOW_MS || !(data.opt("force") instanceof Boolean)) return false;
            if (expectedId != null && !expectedId.equals(id)) return false;
            File receipts = new File(stateDir, "manual-" + kind + "-receipts");
            // An explicit newer click may supersede the old request during the handoff.
            return !new File(receipts, id + ".submitted").exists();
        } catch (Throwable ignored) { return false; }
    }

    public static Runnable enrollBiliAccount(Context c,String bot,String slot,boolean fresh){return BiliProtocolControl.enroll(c,bot,slot,fresh);}
    public static void startBiliProtocol(Context c,String bot,String binding,String peer){BackgroundPolicy.allowBinding(c,bot,binding);BiliProtocolControl.start(c,bot,binding,peer);}
    public static void restartBiliProtocol(Context c,String bot,String binding,String peer){BackgroundPolicy.allowBinding(c,bot,binding);BiliProtocolControl.restart(c,bot,binding,peer);}
    public static void stopBiliProtocol(String bot,String binding){BackgroundPolicy.setStopped("bili."+bot+"."+binding,true);BiliProtocolControl.stop(bot,binding);}
    public static org.json.JSONObject biliProtocolStatus(String bot,String binding){return BiliProtocolControl.status(bot,binding);}
    public static boolean hasBiliSession(Context c,String bot,String binding){return BiliProtocolControl.hasSaved(c,bot,binding);}
    public static boolean forgetBiliSession(Context c,String bot,String binding){return BiliProtocolControl.forget(c,bot,binding);}
    public static void reauthorizeBiliProtocol(Context c,String bot,String binding,String peer){BiliProtocolControl.reauthorize(c,bot,binding,peer);}
    public static String biliAuthorizationLink(String bot,String binding){return BiliProtocolControl.authorizationLink(bot,binding);}
    public static String biliBlackboxLog(int lines){return BiliProtocolControl.blackboxLog(lines);}
    public static org.json.JSONObject importBiliCookie(Context c,String bot,String binding,String expectedUid,boolean newSlot,String rawCookie,String acTimeValue){return BiliProtocolControl.importManualSession(c,bot,binding,expectedUid,newSlot,rawCookie,acTimeValue);}
    public static void setBindingToken(Context c,String bot,String binding,String token){ BindingControl.token(c,bot,binding,token); }
    public static void startBoundBot(Context c,String bot){
        if (!running) start(c);
        SavedBindingStartup.onStart(c,bot);
        queueBoundBot(c,bot);
    }
    static void queueBoundBot(Context c,String bot){
        if(InstalledRuntimeHost.core(c.getFilesDir(),bot)!=null){dispatchBoundStart(c,bot,InstalledRuntimeHost.request(c.getFilesDir(),bot,true));return;}
        dispatchBoundStart(c,bot,BindingControl.queue(bot));
    }
    static boolean canRunBiliBehavior(){ return running && !agentStopRequested && isAgentRunning(); }
    static void onProtocolVerified(Context c,String bot,String binding){
        if (!running || BackgroundPolicy.stopped(c) || BackgroundPolicy.wasStopped(c, "bound." + bot)
                || BackgroundPolicy.wasStopped(c, "bili." + bot + "." + binding)) return;
        if(InstalledRuntimeHost.core(c.getFilesDir(),bot)!=null){dispatchBoundStart(c,bot,InstalledRuntimeHost.request(c.getFilesDir(),bot,false),"bilibili",binding);return;}
        dispatchBoundStart(c,bot,BindingControl.verifiedTicket(c,bot,binding));
    }
    private static void dispatchBoundStart(Context c,String bot,String ticket){dispatchBoundStart(c,bot,ticket,null,null);}
    private static void dispatchBoundStart(Context c,String bot,String ticket,String platform,String slot){
        if(ticket==null)return;
        Intent i=new Intent(c,ContainerService.class).setAction("com.whaleonebot.BOUND").putExtra("bot",bot).putExtra("ticket",ticket).putExtra("platform",platform).putExtra("slot",slot);
        if(Build.VERSION.SDK_INT>=26)c.startForegroundService(i);else c.startService(i);
    }
    public static void stopBoundBot(String bot){
        BackgroundPolicy.setStopped("bound." + bot, true);
        stopBotWorkers(bot);
    }
    private static void stopBotWorkers(String bot) {
        BiliProtocolControl.stopBotAccounts(bot);
        BindingControl.stop(bot);
        InstalledRuntimeHost.stop(bot);
    }
    public static void startInstalledPlatform(Context c,String bot,String platform)throws Exception {
        File files=c.getFilesDir();String ticket=InstalledRuntimeHost.requestPlatform(files,bot,platform);if(ticket==null)throw new IllegalStateException("platform unavailable");
        if (!running) start(c);
        if("bilibili".equals(platform)) SavedBindingStartup.onStart(c,bot);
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
    public static void stopInstalledBinding(String bot,String binding){
        BackgroundPolicy.setStopped("bili."+bot+"."+binding,true);
        InstalledRuntimeHost.stopBinding(bot,binding);
    }
    public static java.io.Closeable pauseForMaintenance(Context c,String bot)throws java.io.IOException{return InstalledRuntimeHost.pause(c,bot);}
    public static org.json.JSONObject bindingStatus(Context c, String bot) {
        File files = c.getFilesDir();
        org.json.JSONObject res = InstalledRuntimeHost.core(files, bot) != null
                ? InstalledRuntimeHost.status(c, bot)
                : BindingControl.status(c, bot);
        // 统一状态真源：新建的主机器人（bot-<uuid>）实际由 container-bot.mjs --with-agent 运行，
        // 若受管宿主/BindingControl 未持有该进程而返回 stopped/stale，回退到真实活体探针，消除同页「已停止 vs 在线」分裂。
        try {
            String st = res == null ? "" : res.optString("state", "");
            if ("stopped".equals(st) || "stale".equals(st) || st.isEmpty()) {
                com.whaleonebot.ui.BotRegistry.Bot primary = com.whaleonebot.ui.BotRegistry.primary();
                boolean isPrimary = (primary != null && bot != null && bot.equals(primary.id))
                        || "whale-1".equals(bot);
                if (isPrimary) {
                    LiveRuntimeProbe probe = probeLiveRuntime(files);
                    if (probe.agentAlive) {
                        if (res == null) res = new org.json.JSONObject();
                        res.put("state", "running");
                        if (probe.onebotPort > 0) res.put("onebotPort", probe.onebotPort);
                        if (probe.agentPid > 0) res.put("agentPid", probe.agentPid);
                    } else if (probe.onebotAlive) {
                        if (res == null) res = new org.json.JSONObject();
                        res.put("state", "protocol_only");
                        if (probe.onebotPort > 0) res.put("onebotPort", probe.onebotPort);
                    }
                }
            }
        } catch (Throwable ignored) {}
        return res;
    }

    /** [layer: shell-android] 供远程宿主定位受管核心的实例 config.json（与 MainActivity.botConfigFile 同源）。 */
    public static File managedConfigFile(File files, String botId) {
        String core = InstalledRuntimeHost.core(files, botId);
        return core == null ? null : new File(InstalledRuntimeHost.data(files, core), "config.json");
    }

    public static boolean botRunning() {
        Process current = botProc;
        return current != null && current.isAlive();
    }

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
        // Q15 修复：独立常驻主机器人核心（agentProc）活着即视为 agentAlive，彻底告别 QQ 未登录时误报运行端未启动
        boolean standaloneAgentAlive = isAgentRunning();
        File botJson = new File(files, "rootfs/opt/whale/qq-state/bot.json");
        if (!botJson.isFile() || botJson.length() <= 0 || botJson.length() > 262144) {
            return new LiveRuntimeProbe(standaloneAgentAlive, false, 0, 0, standaloneAgentAlive ? "agent-running" : "", "");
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
            boolean pidKnown = agentPid > 1;
            boolean pidAlive = pidKnown && new File("/proc/" + agentPid).isDirectory();
            boolean portListening = obPort > 0 && isTcpPortListening(obPort);
            boolean botProcessAlive = botRunning();

            boolean onebotAlive = !botStopRequested && obPort > 0 && (portListening || (botProcessAlive && freshFile
                    && ("onebot-ready".equals(phase) || "agent-running".equals(phase))));
            // OneBot 端口只证明协议端存在；旧版内嵌核心另查 PID。
            boolean agentAlive = standaloneAgentAlive
                    || (!agentStopRequested && "agent-running".equals(phase) && pidAlive);
            return new LiveRuntimeProbe(agentAlive, onebotAlive, onebotAlive ? obPort : 0,
                    agentAlive && pidAlive ? agentPid : 0, phase, onebotAlive ? uin : "");
        } catch (Throwable ignored) {
            return new LiveRuntimeProbe(standaloneAgentAlive, false, 0, 0, standaloneAgentAlive ? "agent-running" : "", "");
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
        synchronized (BOT_START_LOCK) {
            Process p = botProc;
            botProc = null;
            if (p != null) { try { p.destroy(); } catch (Throwable ignored) {} }
        }
    }

    /** 级别 1 · 进程内热重连 QQ 会话（不断 Node/proot、零影响 B 站与 Agent）；若未跑则自动冷拉起。 */
    public static void hotReconnectQq(final Context c) {
        if (c == null) return;
        final Context app = c.getApplicationContext();
        new Thread(() -> {
            // botRunning(Context) 还包括独立本体，不能据此向已停止的 QQ 投递命令。
            if (running && botRunning()) {
                try {
                    boolean sent = sendBotCommand(app, new org.json.JSONObject()
                            .put("action", "hot_reconnect")
                            .put("reason", "user_manual")
                            .put("at", System.currentTimeMillis()));
                    if (sent) return;
                } catch (Throwable ignored) {}
            }
            startQqOnly(app);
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
            new File(app.getFilesDir(), "rootfs/opt/whale/qq-state/" + MANUAL_QR_FILE).delete();
            new File(app.getFilesDir(), "rootfs/opt/whale/qq-state/manual-quick.json").delete();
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
     * <p>打开 QQ：只启动 QQ 子进程。子进程不会自动登录——免扫码登录与二维码都只在用户明确点击后发起。</p>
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
            android.util.Log.i("WhaleLog", "QQ_START_BY_USER: 启动 QQ 子进程（不自动登录；免扫码与二维码均由用户点击触发）");
            startBot(app, false);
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
                    startBot(app, false);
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
                app.startService(new Intent(app, ContainerService.class).setAction(ACTION_STOP));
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
        BackgroundPolicy.prefs(this);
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
            foregroundReady = true;
        } catch (Throwable t) {
            android.util.Log.e("WhaleOneBot", "startForeground failed", t);
            stopSelf();
            return;
        }
    }

    private boolean initialized;
    private void initializeService() {
        if (initialized) return;
        initialized = true;
        agentStopRequested = BackgroundPolicy.wasStopped(this, BackgroundPolicy.agentKey(this));
        if (logFile != null) log("service onCreate");
        try {
            File lockFile = new File(new File(svcFilesDir(), "tmp"), "container-service.lock");
            serviceInstanceLock = ShellRuntimeGuards.tryAcquireInstanceLock(lockFile, "ContainerService");
            if (serviceInstanceLock == null) {
                logLine("INSTANCE_LOCK: another process holds container-service.lock (continuing defensively)");
            }
        } catch (Throwable ignored) {}
        syncDynamicResolvConf(svcFilesDir(), null);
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
        Intent open = new Intent(this, MainActivity.class).putExtra("open_workbench", true)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        android.app.PendingIntent workbench = android.app.PendingIntent.getActivity(this, 1, open,
                android.app.PendingIntent.FLAG_IMMUTABLE | android.app.PendingIntent.FLAG_UPDATE_CURRENT);
        Notification brief = new Notification.Builder(this, CHANNEL)
                .setContentTitle("WhaleOneBot").setContentText("服务运行中")
                .setSmallIcon(android.R.drawable.stat_notify_sync).setContentIntent(workbench).build();
        return new Notification.Builder(this, CHANNEL).setContentTitle("WhaleOneBot")
                .setContentText("服务运行中 · 点击返回工作台")
                .setCategory(Notification.CATEGORY_SERVICE).setOngoing(true).setOnlyAlertOnce(true)
                .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(brief)
                .setSmallIcon(android.R.drawable.stat_notify_sync).setContentIntent(workbench)
                .build();
    }

    @Override public void onTaskRemoved(Intent rootIntent) {
        if (rootIntent != null && rootIntent.getComponent() != null
                && !MainActivity.class.getName().equals(rootIntent.getComponent().getClassName())) return;
        java.util.Set<String> allowed = new java.util.HashSet<>();
        String primary = "";
        if (BackgroundPolicy.enabled(this)) try {
            org.json.JSONArray bots = BindingControl.bots(getFilesDir());
            primary = BackgroundPolicy.primary(bots);
            for (int i=0; i<bots.length(); i++) {
                org.json.JSONObject bot = bots.getJSONObject(i);
                if (BackgroundPolicy.eligible(this,bot)) allowed.add(bot.getString("id"));
            }
            if (!allowed.isEmpty()) {
                for (int i=0; i<bots.length(); i++) {
                    String id = bots.getJSONObject(i).getString("id");
                    if (!allowed.contains(id)) {
                        stopExtraBotAgent(id);
                        try { stopBotWorkers(id); }
                        catch (RuntimeException e) { logLine("Failed to stop one background worker"); }
                    }
                }
            }
        } catch (Exception e) { allowed.clear(); }
        if (allowed.isEmpty()) {
            BackgroundPolicy.clearReady(this);
            running = false;
            pendingUserStartQq = false;
            cancelledBoot = worker;
            stopSelf();
        } else if (!allowed.contains(primary)) {
            agentStopRequested = true;
            Process active = agentProc;
            agentProc = null;
            if (active != null) active.destroy();
            pendingUserStartQq = false;
            stopBot(true, this);
        }
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_START : intent.getAction();
        // ★ 每次 startForegroundService 之后系统都给 5 秒窗口要求 startForeground；
        //   onCreate 里已经调过一次，但如果服务实例还活着（onStartCommand 直接进来）就会漏掉，
        //   Android 14 会直接抛 ForegroundServiceDidNotStartInTimeException 把进程打死。
        if (!foregroundReady) return START_NOT_STICKY;
        try { startForeground(1, buildNotification()); }
        catch (RuntimeException e) { stopSelf(); return START_NOT_STICKY; }
        if (ACTION_STOP.equals(action)) {
            pendingQuickBoot.set(null);
            running = false;
            cancelledBoot = worker;
            stopSelf();
            return START_NOT_STICKY;
        }
        boolean boot = intent != null && "boot".equals(intent.getStringExtra(EXTRA_LAUNCH_SOURCE));
        if (intent == null || boot) {
            pendingQuickBoot.set(null);
            if (!BackgroundPolicy.canRecover(this, boot)) {
                if (!initialized) stopSelf();
                return START_NOT_STICKY;
            }
            recovering = true;
            pendingUserStartQq = false;
        } else if ((ACTION_START.equals(action) || "com.whaleonebot.BOUND".equals(action)) && BackgroundPolicy.stopped(this)) {
            if (!initialized) stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_START_AGENT.equals(action) || ACTION_LOGIN.equals(action) || ACTION_REFRESH_QR.equals(action)) {
            BackgroundPolicy.userStart(this);
        }
        if (!initialized && (ACTION_STOP_AGENT.equals(action) || ACTION_STOP_GATEWAY.equals(action))) {
            stopSelf();
            return START_NOT_STICKY;
        }
        initializeService();
        acquireKeepAliveLocks();
        if (ACTION_STOP_AGENT.equals(action)) {
            agentStopRequested = true;
            Process ap = agentProc;
            agentProc = null;
            if (ap != null) { try { ap.destroy(); } catch (Throwable ignored) {} }
            logLine("AGENT: stopped by user (QQ/platforms untouched)");
            return START_STICKY;
        }
        if (ACTION_START_AGENT.equals(action)) {
            agentStopRequested = false;
            if (!running && (worker == null || !worker.isAlive())) {
                worker = new Thread(this::boot, "whale-boot");
                worker.start();
            } else if (agentContainerReady) {
                startAgentInternal();
            }
            return START_STICKY;
        }
        if (ACTION_STOP_GATEWAY.equals(action)) {
            Process gp = gatewayProc;
            gatewayProc = null;
            if (gp != null) { try { gp.destroy(); } catch (Throwable ignored) {} }
            logLine("GATEWAY: stopped by user");
            return START_STICKY;
        }
        if (ACTION_START_GATEWAY.equals(action)) {
            if (!running && (worker == null || !worker.isAlive())) {
                worker = new Thread(this::boot, "whale-boot");
                worker.start();
            }
            startGatewayInternal();
            return START_STICKY;
        }
        if ("com.whaleonebot.BOUND".equals(action)) {
            String bot=intent.getStringExtra("bot");
            String ticket=intent.getStringExtra("ticket");new Thread(()->{if(InstalledRuntimeHost.core(getFilesDir(),bot)!=null)InstalledRuntimeHost.reconcile(this,bot,ticket,intent.getStringExtra("platform"),intent.getStringExtra("slot"));else if(intent.getStringExtra("platform")==null)BindingControl.launch(this,bot,ticket);},"bound-start").start();
            return START_STICKY;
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
            final File files = svcFilesDir();
            File qq = new File(files, "rootfs/opt/whale/qq-state");
            final boolean force = intent != null && intent.getBooleanExtra(EXTRA_FORCE_QR, false);
            try {
                publishManualLogin(qq, force, "qr");
            } catch (Exception e) {
                logLine("LOGIN: could not persist the user QR intent; no request sent");
                return START_STICKY;
            }
            setBotStopRequested(this, false);
            if (!running && (worker == null || !worker.isAlive())) {
                worker = new Thread(this::boot, "whale-boot");
                worker.start();
            }
            if (!botRunning()) startBot(this, true);
            logLine("LOGIN: one manual QR intent queued without retries");
            return START_STICKY;
        }
        if (ACTION_BOT.equals(action)) {
            final File files = svcFilesDir();
            final boolean manualQrStart = intent != null && intent.getBooleanExtra(EXTRA_MANUAL_QR, false);
            final String quickId = intent.getStringExtra(EXTRA_QUICK_ID);
            if (quickId != null) {
                if (manualQrStart || botStopRequested || !isPendingLogin(files, "quick", quickId)) return START_STICKY;
                if (!agentContainerReady) {
                    pendingQuickBoot.set(quickId);
                    if (agentContainerReady) dispatchPendingQuickBoot();
                    return START_STICKY;
                }
            }
            new Thread(() -> {
                // ★ D290 启动锁：把「判断是否在跑 + purgeStale + spawn + 记句柄」整段串行化。
                //   以前这段完全无锁：两个 ACTION_BOT 并发进来会各起一个 container-bot.mjs，
                //   后起的那个再被 purgeStale / 看门狗 SIGKILL（rc=137 事故链的另一环）。
                Process np = null;
                synchronized (BOT_START_LOCK) {
                    if (botStopRequested) { logLine("BOT: cancelled by user stop"); return; }
                    Process p = botProc;
                    if (p != null && p.isAlive()) { logLine("BOT: already running"); return; }
                    try {
                        // 从 Android 侧精确清掉上一代的 bot / agent，仅在真有残留时最多轮询等待 600ms，消除固定 3s 空等。
                        int purged = purgeStale();
                        logLine("BOT: purged stale=" + purged);
                        if (purged > 0) {
                            waitStaleClear(600L);
                        }
                        // 仅恢复意外退出的本体；保留用户明确停机意图。
                        if (!agentStopRequested && agentContainerReady && !isAgentRunning()) startAgentInternal();
                        // Q1 彻底拆树：QQ 协议端进程固定 WHALE_WITH_AGENT=0，不再在进程树内生杀内置核心（由独立 agentProc 常驻托管）
                        // 2026-12-17：注入 WHALE_MSF_IPV4_ONLY=1，根治双栈宽带 PPPoE IPv6 MTU 1492 黑洞导致的 MSF 每 18 秒闪断循环
                        np = spawnInContainerTo(files,
                                "cd /opt/whale && WHALE_WITH_AGENT=0 WHALE_SPOOF_PROC=1 WHALE_MSF_IPV4_ONLY=1 WHALE_FAKE_HOSTNAME=" + fakeHostname(files)
                                + " WHALE_BILI_EXTERNAL_WORKER=1 WHALE_FAKE_MAC=" + fakeMac(files)
                                + " WHALE_GNUTLS_LIB=/usr/lib/aarch64-linux-gnu/libgnutls.so.30"
                                + " LD_PRELOAD=/opt/whale/native/libwhale-device.so "
                                + "exec node container-bot.mjs" + (manualQrStart ? " --manual-qr" : "")
                                + (quickId == null ? "" : " --manual-quick=" + quickId),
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
                    final boolean ownsGeneration;
                    synchronized (BOT_START_LOCK) {
                        ownsGeneration = botProc == np;
                        if (ownsGeneration) botProc = null;
                    }
                    logLine("BOT: exit rc=" + rc + " lifetimeMs=" + lifetimeMs);
                    if (!ownsGeneration) return;
                    if (rc == MANUAL_QR_HANDOFF_EXIT) {
                        if (ownsGeneration && !botStopRequested && canHandOffManualQr(files)) {
                            logLine("BOT: resuming the pending user QR intent in a fresh generation");
                            startBot(this, true);
                        } else {
                            logLine("BOT: no live user QR intent to hand off; waiting for manual action");
                        }
                        return;
                    }
                    // container-bot reserves 42 for an intentional terminal stop (ticket loss or explicit kick).
                    // Stop even if the snapshot is unavailable: a stale/missing file must not start a new login.
                    if (rc == 42) {
                        consecutiveEarlyExits = 0;
                        String terminalRaw = readBotStateJson(files);
                        QqAuthState last = QqAuthState.parseBotJson(terminalRaw, botStateAgeMs(files));
                        File snapshotFile = new File(files, "rootfs/opt/whale/qq-state/bot.json");
                        boolean terminalSnapshot = snapshotFile.lastModified() >= botSpawnAt
                                && !last.snapshotStale && last.hasConfirmedSessionEnd();
                        try {
                            org.json.JSONObject snap = new org.json.JSONObject()
                                    .put("phase", terminalSnapshot ? last.phase : "process-exit")
                                    .put("offlineReason", terminalSnapshot ? last.offlineReason : "")
                                    .put("rc", rc).put("lifetimeMs", lifetimeMs);
                            if (terminalSnapshot) {
                                org.json.JSONObject record = new org.json.JSONObject(terminalRaw);
                                for (String key : new String[]{"incidentId", "loginSegmentId"}) {
                                    String id = record.optString(key, "");
                                    if (id.matches("(?:end|login)-[0-9a-f-]{36}")) snap.put(key, id);
                                }
                                org.json.JSONObject health = record.optJSONObject("health");
                                if (health != null) snap.put("relatedBootId", health.optString("bootId", ""));
                            }
                            HealthEventWriter.write(files, "result", "QQ_PROCESS_STOPPED_AWAITING_USER",
                                    new org.json.JSONObject().put("id", "botProcessExit").put("actual", rc),
                                    snap, "observed", "", "", "", "QQ 已按会话终止流程退出，等待人工登录");
                        } catch (Throwable ignored) {}
                        logLine("BOT: QQ 会话已停止，等待人工登录；不执行自动重拉");
                        return;
                    }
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
                    if (manualQrStart || !ownsGeneration) return;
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
                            if (!botStopRequested && running) startBot(this, false);
                        } else {
                            // QQ 子进程异常退出：不再自动重拉，更不会因此产生一次新的登录。
                            com.whaleonebot.ui.KeepAliveProfile prof = readKeepAliveProfile(files);
                            logLine("BOT: 异常退出后不自动重拉（保活模式=" + prof.mode + "）；请手动点「打开 QQ」或获取二维码");
                            postOfflineNotification(this,
                                    "QQ 机器人进程已退出",
                                    "未自动重登。请打开 App 手动点「打开 QQ」或获取二维码恢复。",
                                    "");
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
        DouyinSessionVerifier.stopKeepAliveLoop();
        releaseKeepAliveLocks();
        if(http!=null)http.stop();
        try {
            ShellRuntimeGuards.InstanceLock lk = serviceInstanceLock;
            serviceInstanceLock = null;
            if (lk != null) lk.close();
        } catch (Throwable ignored) {}
        stopContainer();
        super.onDestroy();
    }

    /** 监听 Android 网络切换/恢复（Wi-Fi ↔ 流量 / 夜间重拨）：动态同步容器 /etc/resolv.conf 并防抖 5s 温和唤醒。 */
    private void registerNetworkRecoveryCallback() {
        try {
            android.net.ConnectivityManager cm =
                    (android.net.ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            android.net.ConnectivityManager.NetworkCallback cb = new android.net.ConnectivityManager.NetworkCallback() {
                @Override
                public void onLinkPropertiesChanged(android.net.Network network, android.net.LinkProperties lp) {
                    syncDynamicResolvConf(svcFilesDir(), lp);
                }

                @Override
                public void onAvailable(android.net.Network network) {
                    try {
                        android.net.LinkProperties lp = cm.getLinkProperties(network);
                        syncDynamicResolvConf(svcFilesDir(), lp);
                    } catch (Throwable ignored) {}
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

    /** P1-1：从 Android ConnectivityManager 读取当前网络 DNS，带 SHA-256 守卫同步至容器 /etc/resolv.conf。 */
    private void syncDynamicResolvConf(File files, android.net.LinkProperties explicitLp) {
        if (files == null) return;
        try {
            File etcDir = new File(files, "rootfs/etc");
            if (!etcDir.isDirectory()) return;
            android.net.LinkProperties lp = explicitLp;
            if (lp == null) {
                android.net.ConnectivityManager cm =
                        (android.net.ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm != null && Build.VERSION.SDK_INT >= 23) {
                    android.net.Network active = cm.getActiveNetwork();
                    if (active != null) lp = cm.getLinkProperties(active);
                }
            }
            List<String> dnsList = new ArrayList<>();
            if (lp != null && lp.getDnsServers() != null) {
                for (java.net.InetAddress addr : lp.getDnsServers()) {
                    if (addr != null && addr.getHostAddress() != null) {
                        dnsList.add(addr.getHostAddress());
                    }
                }
            }
            File resolv = new File(etcDir, "resolv.conf");
            boolean changed = ShellRuntimeGuards.syncResolvConfIfChanged(resolv, dnsList);
            if (changed) {
                logLine("NET_DNS_SYNC: updated /etc/resolv.conf (servers=" + dnsList.size() + ")");
            }
        } catch (Throwable t) {
            android.util.Log.w("WhaleLog", "syncDynamicResolvConf failed", t);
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
                    .put("msfDownHoldSec", next.msfDownHoldSec)
                    .put("inboundSilenceSec", next.inboundSilenceSec)
                    .put("watchdogEnabled", next.watchdogEnabled)
                    .put("componentRestart", next.effectiveComponentRestart())
                    .put("componentHangRecovery", next.effectiveComponentHangRecovery())
                    .put("autoLogin", false);
            HealthEventWriter.write(files, "config", "CONFIG_CHANGED", rule, snap, "observed", "", "", "", note);
        } catch (Throwable ignored) { }
        return true;
    }

    /**
     * 历史「24h 自动快登重拉」计数。Q09 之后不再有自动登录路径，这个数字只作历史展示：
     * 不再新增、不再作为任何动作的准入条件。
     */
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

    private final PlatformObservations platformObservations = new PlatformObservations();
    private boolean platformSampleMissing;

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
                    if ("verified".equals(st) && (row.accountId==null || row.accountId.isEmpty()
                            || !row.accountId.equals(bs.optString("selfId")))) st="identity_mismatch";
                    String code = platformObservations.observe(key,true,st);
                    if (!code.isEmpty()) {
                        org.json.JSONObject sn = new org.json.JSONObject()
                                .put("phase", st).put("platform", "bilibili").put("botId",b.id).put("slotId",row.id);
                        HealthEventWriter.write(files, "platform", code,
                                new org.json.JSONObject().put("id", "biliState").put("actual", st),
                                sn, "observed", "", "", "",
                                "B 站状态记录：" + st);
                    }
                }
                // 2. 抖音登录态
                String dKey = "douyin:" + b.id;
                com.whaleonebot.ui.DouyinSettings.SessionSummary dy =
                        com.whaleonebot.ui.DouyinSettings.sessionSummary(this, b.id);
                if (dy != null && dy.saved) {
                    String st = dy.state == null ? "" : dy.state;
                    String code = platformObservations.observe(dKey,false,st);
                    if (!code.isEmpty()) {
                        org.json.JSONObject sn = new org.json.JSONObject()
                                .put("phase", st).put("platform", "douyin").put("botId",b.id);
                        HealthEventWriter.write(files, "platform", code,
                                new org.json.JSONObject().put("id", "douyinState").put("actual", st),
                                sn, "observed", "", "", "",
                                "抖音状态记录：" + st);
                    }
                } else if (dy != null) platformObservations.observe(dKey,false,"removed");
            }
            platformSampleMissing=false;
        } catch (Throwable ignored) {
            if (!platformSampleMissing) HealthEventWriter.write(files,"platform","PLATFORM_SAMPLE_MISSING",
                    null,null,"observed","","","本轮平台状态未完整读取","本轮平台状态采样中断");
            platformSampleMissing=true;
        }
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
            if (frozen && freezeLatch && prof.effectiveComponentRestart()) {
                if (!freezeGentleAttempted) {
                    freezeGentleAttempted = true;
                    freezeGentleAt = now;
                    try {
                        sendBotCommand(this, new org.json.JSONObject()
                                .put("action", "wake_session").put("reason", "limited_freeze_gentle"));
                        logLine("LIMITED_FREEZE_GENTLE: 本地硬冻结已达 " + (age / 1000L) + "s，先发 1 次不掐网温和唤醒");
                    } catch (Throwable ignored) { }
                } else if (!freezeRecoveryTried && freezeGentleAt > 0L && (now - freezeGentleAt >= 60_000L)) {
                    // 轻同步后仍无心跳：只通知，不重启、不重登。
                    freezeRecoveryTried = true;
                    HealthEventWriter.write(files, "action", "LOCAL_FREEZE_AWAITING_USER",
                            new org.json.JSONObject().put("id", "limitedFreezeRecover").put("actual", age),
                            new org.json.JSONObject().put("phase", auth.phase).put("heartbeatAgeMs", age),
                            "observed", "", "", "", "轻同步后本地心跳仍未恢复，未自动重启或登录，等待人工处理");
                    logLine("LIMITED_FREEZE_GIVE_UP: 轻同步后心跳未恢复，不自动重启或登录");
                    postOfflineNotification(this,
                            "QQ 机器人进程硬冻结，需要手动恢复",
                            "检测到 QQ 本地心跳停更超过 " + (age / 1000L) + " 秒，未自动重登，请点开 App 手动处理。",
                            "");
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
            if (wakeLock != null) {
                // P1-2：采用 10 分钟租期 + 每 9 分钟周期续租，防国产 ROM 静默回收无超时静态锁
                wakeLock.acquire(WAKE_LOCK_LEASE_MS);
            }
            if (wakeLockRenewTimer == null && wakeLock != null) {
                wakeLockRenewTimer = new java.util.Timer("whale-wakelock-renew", true);
                wakeLockRenewTimer.scheduleAtFixedRate(new java.util.TimerTask() {
                    @Override public void run() {
                        renewWakeLockIfRunning();
                    }
                }, WAKE_LOCK_RENEW_PERIOD_MS, WAKE_LOCK_RENEW_PERIOD_MS);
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

    private synchronized void renewWakeLockIfRunning() {
        try {
            if (!running && !isAgentRunning() && !botRunning()) return;
            if (wakeLock != null) wakeLock.acquire(WAKE_LOCK_LEASE_MS);
        } catch (Throwable ignored) {}
    }

    private synchronized void releaseKeepAliveLocks() {
        try {
            if (wakeLockRenewTimer != null) {
                wakeLockRenewTimer.cancel();
                wakeLockRenewTimer = null;
            }
        } catch (Throwable ignored) {}
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Throwable ignored) {}
        try {
            if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        } catch (Throwable ignored) {}
    }

    // ------------------------------------------------------------------ boot

    // 只为首次启动铺环境。已有目录（包括损坏或未识别的镜像）留给显式修复流程。
    private boolean prepareBootRootfs(File rootfs) {
        synchronized (com.whaleonebot.ui.BundledEnvironment.class) {
            if (cancelledBoot == Thread.currentThread()) return false;
            if (java.nio.file.Files.notExists(rootfs.toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS)
                    && !com.whaleonebot.ui.BundledEnvironment.ensure(this)) {
                writeRootfsState(false, "内置环境部署失败，请在设置 → 环境配置中重试");
                return false;
            }
        }
        return cancelledBoot != Thread.currentThread();
    }

    private void boot() {
        Process bootProcess = null;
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

            if (!prepareBootRootfs(rootfs)) return;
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
                    && new File(whaleDir, "openai-gateway-host.mjs").isFile()
                    && new File(healthDir, "events.mjs").isFile()
                    && new File(healthDir, "settlement.mjs").isFile()
                    && new File(healthDir, "manual-qr-request.mjs").isFile()
                    && new File(bridgeDir, "native-bridge.mjs").isFile()
                    && new File(bridgeDir, "proxy-fetch.mjs").isFile()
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
                extractAssetAlways("health/manual-qr-request.mjs", new File(healthDir, "manual-qr-request.mjs"), 0644);
                // [layer: environment] 保活参数契约（默认值 + 用户可调 + 上下限防呆）。
                // container-bot.mjs 以相对路径 import ./health/keepalive-config.mjs，缺了它不会崩
                // （动态 import 已 try/catch），但用户的自定义设置会全部退回默认值。
                extractAssetAlways("health/keepalive-config.mjs", new File(healthDir, "keepalive-config.mjs"), 0644);
                extractAssetAlways("container-health-writer.mjs", new File(whaleDir, "container-health-writer.mjs"), 0644);
                extractAssetAlways("binding-host.mjs", new File(whaleDir,"binding-host.mjs"),0644);
                extractAssetAlways("bili-protocol-host.mjs",new File(whaleDir,"bili-protocol-host.mjs"),0644);
                try { extractAssetAlways("openai-gateway-host.mjs", new File(whaleDir, "openai-gateway-host.mjs"), 0644); } catch (Throwable ignored) {}
                File whaleNativeDir = new File(whaleDir, "native");
                mkdirs(whaleNativeDir);
                try { extractAssetAlways("native/libwhale-device.so", new File(whaleNativeDir, "libwhale-device.so"), 0755); }
                catch (Throwable t) { logLine("device shim: " + t); }
                // [layer: shell-android] legacy 与内置环境均须同步最新 loader.node 与 libonebot-node-host.so
                // （loader.node 负责 RTLD_GLOBAL 载入 libgnutls.so.30；libonebot-node-host.so 补齐 NodeContextifyContextMetrics1
                // 消除 wrapper.node 报 dlsym failed NodeContextifyContextMetrics1 / getNodeGetJsListApi failed）；
                // 仍不覆盖 legacy 原有的图形库。
                try { extractAssetAlways("native/loader.node", new File(whaleNativeDir, "loader.node"), 0755); }
                catch (Throwable t) { logLine("loader.node sync: " + t); }
                try { extractAssetAlways("native/libonebot-node-host.so", new File(whaleNativeDir, "libonebot-node-host.so"), 0755); }
                catch (Throwable t) { logLine("node-host sync: " + t); }
                mkdirs(bridgeDir);
                for(String n:new String[]{"error.mjs","native-bridge.mjs","proxy-fetch.mjs","qq-profile.mjs","rkey.mjs","web-cgi.mjs"}){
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
            // APK 升级后同步增量升级内置核心源码（仅覆写源码，严格保护 data/、config.json 与 node_modules）
            try {
                String syncRes = com.whaleonebot.ui.BundledEnvironment.syncBundledAgentAppIfNewer(this, rootfs, apkStamp);
                log("sync agent-app: " + syncRes);
            } catch (Throwable syncErr) {
                log("syncBundledAgentAppIfNewer warn: " + syncErr);
            }
            // 同步落地所有核心实例已安排的 pending 版本切换（修复核心维护页「已安排切换重启不生效」）
            try {
                java.util.List<String> switched = com.whaleonebot.install.CoreInstaller.applyAllPendingOnNormalStart(getFilesDir());
                if (switched != null && !switched.isEmpty()) {
                    log("core pending switch applied: " + switched);
                }
            } catch (Throwable swErr) {
                log("applyAllPendingOnNormalStart warn: " + swErr);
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
                // 同步为内置运行端 /input/agent-app 补齐相对路径 node_modules 软链与 package.json：
                // bot-core-*.zip 不含 node_modules，相对路径 ../../opt/whale/node_modules 在宿主机与 proot 内均有效。
                File agentAppDir = new File(rootfs, "input/agent-app");
                if (agentAppDir.isDirectory() && optNodeModules.isDirectory()) {
                    File agentPkg = new File(agentAppDir, "package.json");
                    if (!agentPkg.isFile()) {
                        writeUtf8(agentPkg, "{\"name\":\"whale-agent-app\",\"type\":\"module\",\"private\":true}\n");
                    }
                    File agentNm = new File(agentAppDir, "node_modules");
                    boolean agentNmReady = new File(agentNm, "ws").exists();
                    if (!agentNmReady) {
                        boolean isRealNonEmptyDir = false;
                        try {
                            boolean isLink = java.nio.file.Files.isSymbolicLink(agentNm.toPath());
                            if (!isLink && agentNm.isDirectory()) {
                                String[] kids = agentNm.list();
                                isRealNonEmptyDir = kids != null && kids.length > 0;
                            }
                        } catch (Throwable ignored) {}
                        if (!isRealNonEmptyDir) {
                            try { java.nio.file.Files.deleteIfExists(agentNm.toPath()); } catch (Throwable ignored) {}
                            try {
                                android.system.Os.symlink("../../opt/whale/node_modules", agentNm.getAbsolutePath());
                                logLine("linked /input/agent-app/node_modules -> ../../opt/whale/node_modules");
                            } catch (Throwable linkErr) {
                                logLine("link /input/agent-app/node_modules failed: " + linkErr);
                            }
                        }
                    }
                }
            } catch (Throwable nmErr) {
                logLine("ensure /qq-onebot & /input/agent-app node_modules failed: " + nmErr);
            }
            // ★ 2026-11-24 修正：native 桥与那 525 个图形库**只在「内置环境」这条路上释放**。
            //   legacy（debug 的老 Debian rootfs）本来就有这些，且版本更新；无条件覆盖会把它换成旧库，
            //   真机后果是 QQ 内核每收一条消息都打 `dlsym failed NodeContextifyContextMetrics1`，
            //   协议端 online 起不来、发送侧 http identity probe 一直被拒（机器人"活着但不回话"）。
            if(managedImage){
            // [layer: shell-android] 外壳层释放协议端 ARM64 原生桥产物到容器 /opt/whale/native/。
            // loader.node 已于 2026-11-25 改用 dladdr 同目录解析 libonebot-node-host.so（src/native/loader-bootstrap.cc），
            // 彻底根治旧编译机绝对路径硬编码，原 <repo>/.tmp/... 伪造目录补偿层已按 P3 删除。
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
            // 2026-12-18（P0-2）：默认启用 PRoot seccomp 加速（真机实测 50K readSync 3535ms -> 44ms，提速 80.3 倍，
            // 消除 O3 145MB 扫描拖垮手机 CPU 91% 与 1502/1504 超时）；仅老内核实测降级标记存在时回退 PROOT_NO_SECCOMP=1。
            final boolean seccompDisabledFallback = ShellRuntimeGuards.isSeccompFallbackEnabled(files);
            if (seccompDisabledFallback) {
                env.put("PROOT_NO_SECCOMP", "1");
                logLine("PROOT_SECCOMP=disabled (fallback flag present)");
            } else {
                env.remove("PROOT_NO_SECCOMP");
                logLine("PROOT_SECCOMP=enabled (fast path)");
            }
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
            if (cancelledBoot == Thread.currentThread()) return;
            bootProcess = pb.start();
            if (cancelledBoot == Thread.currentThread()) { bootProcess.destroy(); return; }
            proc = bootProcess;
            running = true;
            if (cancelledBoot == Thread.currentThread()) { bootProcess.destroy(); return; }
            containerPid = pidOf(bootProcess);
            log("容器 pid=" + containerPid);
            BufferedReader r = new BufferedReader(new InputStreamReader(bootProcess.getInputStream(), "UTF-8"));
            String line;
            boolean savedBindingsChecked=false;
            boolean seccompFatalDetected = false;
            while ((line = r.readLine()) != null) {
                log("[container] " + line);
                if (!seccompDisabledFallback && ShellRuntimeGuards.looksLikeSeccompFatalLine(line)) {
                    seccompFatalDetected = true;
                }
                if(!savedBindingsChecked && line.contains("--- container ready ---")){
                    savedBindingsChecked=true;
                    if (cancelledBoot == Thread.currentThread()) break;
                    agentContainerReady = true;
                    if (recovering && !BackgroundPolicy.primaryAllowed(this)) agentStopRequested = true;
                    if (!canResumeWorkers()) break;
                    BackgroundPolicy.ready(this);
                    dispatchPendingQuickBoot();
                    // Q1/Q2：容器就绪后自动拉起独立常驻主机器人核心（严守绝不自动拉起/登录 QQ），让用户进 App 即看心情与全看板
                    if (!agentStopRequested) startAgentInternal();
                    try { InstalledRuntimeHost.containerReady(this); }
                    catch (Throwable t) { log("installed runtime startup failed: " + t); }
                    for (String id : pendingExtras.keySet()) {
                        Runnable task = pendingExtras.remove(id);
                        if (task != null && canResumeWorkers()) task.run();
                    }
                    try { SavedBindingStartup.onReady(this); }
                    catch (Throwable t) { log("saved binding startup failed: " + t); }
                    if (canResumeWorkers()) maybeAutoStartMobileGateway();
                }
                // 容器就绪后不再因保活模式、闹钟来源或陈旧快照自动拉起 QQ。
                // 免扫码登录与二维码都只由用户显式操作触发。
                final boolean userRequestedQq = pendingUserStartQq && !botStopRequested;
                if (!autoBotStarted && line.contains("--- container ready ---") && userRequestedQq) {
                    autoBotStarted = true;
                    pendingUserStartQq = false;
                    log("容器就绪 → 执行用户点击的「打开 QQ」请求");
                    startBot(this, false);
                } else if (!autoBotStarted && line.contains("--- container ready ---") && !userRequestedQq) {
                    autoBotStarted = true;
                    log("容器就绪 → 不自动拉起 QQ（登录仅由用户显式触发）");
                }
            }
            int rc = bootProcess.waitFor();
            log("容器退出 rc=" + rc);
            if (!savedBindingsChecked && !seccompDisabledFallback && (seccompFatalDetected || rc == 159)) {
                try {
                    File flag = new File(files, ShellRuntimeGuards.PROOT_SECCOMP_FALLBACK_FLAG);
                    if (flag.getParentFile() != null) flag.getParentFile().mkdirs();
                    writeUtf8(flag, "fallback_at=" + System.currentTimeMillis() + " rc=" + rc + "\n");
                    logLine("PROOT_SECCOMP_FALLBACK_ARMED: 老内核检测到 seccomp 异常（rc=" + rc + "），下次启动将自动降级");
                } catch (Throwable ignored) {}
            }
        } catch (Throwable t) {
            log("!! boot 异常: " + t);
        } finally {
            agentContainerReady = false;
            if (bootProcess != null && proc == bootProcess) {
                running = false;
                proc = null;
            }
            if (logw != null) logw.close();
        }
    }

    /** Q1：在独立 proot 进程树中拉起主机器人核心（input/agent-app/src/server.js），与 QQ 协议端彻底隔离。 */
    private void startAgentInternal() {
        final File files = svcFilesDir();
        new Thread(() -> {
            Process np = null;
            synchronized (AGENT_START_LOCK) {
                if (agentStopRequested || !agentContainerReady || !running) return;
                Process cur = agentProc;
                if (cur != null && cur.isAlive()) return;
                try {
                    File dataDir = new File(files, "rootfs/agent/data");
                    File homeDir = new File(files, "rootfs/agent/home");
                    mkdirs(dataDir);
                    mkdirs(homeDir);
                    File cfgFile = new File(dataDir, "config.json");
                    if (!cfgFile.isFile()) {
                        java.nio.file.Files.write(cfgFile.toPath(),
                                "{\"server\":{\"host\":\"127.0.0.1\",\"port\":41907},\"runtime\":{\"mode\":\"active\",\"paused\":false}}\n"
                                        .getBytes(java.nio.charset.StandardCharsets.UTF_8));
                    }
                    File outLog = new File(files, "rootfs/opt/whale/qq-state/agent-standalone.log");
                    mkdirs(outLog.getParentFile());
                    // Bind private room history to the registered local owner, never
                    // to whichever device is currently selected by the dashboard.
                    String owner = "";
                    try { owner = BackgroundPolicy.primary(BindingControl.bots(files)); }
                    catch (Exception unavailable) { logLine("AGENT: local owner unavailable; private rooms disabled"); }
                    String identity = owner.matches("[A-Za-z0-9_-]{1,64}") && !"default".equals(owner)
                            ? " WHALE_BOT_ID=" + owner : " WHALE_ROOM_DISABLED=1";
                    String cmd = "cd /input/agent-app"
                            + " && HOME=/agent/home QQ_AGENT_DATA_DIR=/agent/data AGENT_DATA_DIR=/agent/data"
                            + identity
                            + " WHALE_STATE_DIR=/opt/whale/qq-state"
                            + " exec node /input/agent-app/src/server.js --whale-standalone-agent";
                    np = spawnInContainerTo(files, cmd, outLog);
                    agentProc = np;
                    if (agentStopRequested || !agentContainerReady || !running) {
                        agentProc = null;
                        np.destroy();
                        return;
                    }
                    logLine("AGENT: standalone core started pid=" + pidOf(np));
                } catch (Throwable t) {
                    logLine("AGENT FAIL: " + t);
                    return;
                }
            }
            try {
                int rc = np.waitFor();
                logLine("AGENT: exited rc=" + rc);
            } catch (InterruptedException ignored) {
            } finally {
                synchronized (AGENT_START_LOCK) {
                    if (agentProc == np) agentProc = null;
                }
            }
        }, "whale-standalone-agent").start();
    }

    /** Q11：检查手机端 /opt/whale/gateway-config.json，若用户开启了本地模型网关则自动拉起 41929。 */
    private void maybeAutoStartMobileGateway() {
        try {
            File gwCfg = new File(svcFilesDir(), "rootfs/opt/whale/gateway-config.json");
            if (!gwCfg.isFile()) return;
            org.json.JSONObject obj = new org.json.JSONObject(new String(
                    java.nio.file.Files.readAllBytes(gwCfg.toPath()), java.nio.charset.StandardCharsets.UTF_8));
            if (obj.optBoolean("enabled", false)) startGatewayInternal();
        } catch (Throwable ignored) {}
    }

    private void startGatewayInternal() {
        final File files = svcFilesDir();
        new Thread(() -> {
            Process np = null;
            synchronized (GATEWAY_LOCK) {
                Process cur = gatewayProc;
                if (cur != null && cur.isAlive()) return;
                try {
                    File outLog = new File(files, "rootfs/opt/whale/qq-state/gateway.log");
                    mkdirs(outLog.getParentFile());
                    String cmd = "cd /opt/whale && WHALE_GATEWAY_CONFIG=/opt/whale/gateway-config.json"
                            + " WHALE_AGENT_DATA_DIR=/agent/data exec node /opt/whale/openai-gateway-host.mjs";
                    np = spawnInContainerTo(files, cmd, outLog);
                    gatewayProc = np;
                    logLine("GATEWAY: mobile openai-gateway started pid=" + pidOf(np));
                } catch (Throwable t) {
                    logLine("GATEWAY FAIL: " + t);
                    return;
                }
            }
            try {
                int rc = np.waitFor();
                logLine("GATEWAY: exited rc=" + rc);
            } catch (InterruptedException ignored) {
            } finally {
                synchronized (GATEWAY_LOCK) {
                    if (gatewayProc == np) gatewayProc = null;
                }
            }
        }, "whale-mobile-gateway").start();
    }

    private void stopContainer() {
        cancelledBoot = worker;
        agentContainerReady = false;
        pendingExtras.clear();
        running = false;
        try { InstalledRuntimeHost.stopAll(); }
        catch (RuntimeException e) { logLine("Failed to stop one installed worker"); }
        BindingControl.stopAll();
        BiliProtocolControl.stopAll();
        Process gp = gatewayProc;
        gatewayProc = null;
        if (gp != null) { try { gp.destroy(); } catch (Throwable ignored) {} }
        Process ap = agentProc;
        agentProc = null;
        if (ap != null) { try { ap.destroy(); } catch (Throwable ignored) {} }
        for (Process ep : extraAgentProcs.values()) {
            if (ep != null) { try { ep.destroy(); } catch (Throwable ignored) {} }
        }
        extraAgentProcs.clear();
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
            String existingMac = macFile.isFile() ? readFirstLine(macFile) : "";
            boolean legacyLaaMac = isLaaOrInvalidMac(existingMac);
            if (hostFile.isFile() && !legacyTemplate && macFile.isFile() && !legacyLaaMac && midFile.isFile() && mountsFile.isFile()) {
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
            String macHash = deviceHash(seed, "whale-mac-v2");
            String[] hostPool = new String[]{
                "thinkpad-x1", "ubuntu-workstation", "dell-optiplex", "debian-desktop",
                "matebook-pro", "rog-desktop", "hp-elitebook", "lenovo-yoga"
            };
            int poolIdx = Integer.parseInt(hs.substring(0, 2), 16) % hostPool.length;
            String naturalHost = hostPool[poolIdx] + "-" + hs.substring(2, 6);
            // 使用真实物理网卡厂商 OUI 池（无 0x02 LAA 虚拟网卡位与 0x01 组播位），避免被识别为虚拟机/容器网卡
            String[] realOuis = new String[]{
                "a8:a1:59", "00:e0:4c", "d8:bb:c1", "70:8b:cd",
                "3c:97:0e", "50:eb:f6", "e0:d5:5e", "1c:1b:0d"
            };
            int ouiIdx = Integer.parseInt(macHash.substring(0, 2), 16) % realOuis.length;
            String fixedMac = String.format(java.util.Locale.ROOT, "%s:%s:%s:%s",
                    realOuis[ouiIdx], macHash.substring(2, 4), macHash.substring(4, 6), macHash.substring(6, 8));
            if (!hostFile.isFile() || legacyTemplate) {
                writeUtf8(hostFile, naturalHost + "\n");
            }
            if (!macFile.isFile() || legacyLaaMac) {
                if (legacyLaaMac && existingMac != null && !existingMac.isEmpty()) {
                    logLine("device identity: washing legacy LAA virtual mac to real physical OUI");
                }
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

    /** 判断 MAC 是否非法或带 0x02 LAA 虚拟网卡位 / 0x01 组播位。 */
    static boolean isLaaOrInvalidMac(String s) {
        if (s == null) return true;
        String trimmed = s.trim();
        if (!trimmed.matches("[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}")) return true;
        int b0 = Integer.parseInt(trimmed.substring(0, 2), 16);
        return (b0 & 0x03) != 0;
    }

    /** 读 ensureDeviceIdentity() 持久化的真实物理 OUI 单播 MAC（防 Linux QQ NT GUID 随网络切换漂移）。 */
    static String fakeMac(File files) {
        try {
            File f = new File(files, "rootfs/opt/whale/device/mac");
            if (f.isFile()) {
                String s = readFirstLine(f);
                if (!isLaaOrInvalidMac(s)) return s.trim().toLowerCase(java.util.Locale.ROOT);
            }
        } catch (Throwable ignored) {}
        return "3c:97:0e:4a:7b:21";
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
            // 2026-12-17：写入标准 glibc /etc/gai.conf（IPv4 优先），避免双栈网络下优先走 IPv6 撞上 PPPoE MTU 1492 黑洞
            File gaiConf = new File(etcDir, "gai.conf");
            String gaiCur = readText(gaiConf);
            boolean hasActiveV4Pref = false;
            if (gaiCur != null) {
                for (String ln : gaiCur.split("\n")) {
                    String t = ln.trim();
                    if (!t.startsWith("#") && t.startsWith("precedence") && t.contains("::ffff:0:0/96")) {
                        hasActiveV4Pref = true;
                        break;
                    }
                }
            }
            if (!hasActiveV4Pref) {
                String base = (gaiCur == null || gaiCur.isEmpty()) ? "" : (gaiCur.endsWith("\n") ? gaiCur : gaiCur + "\n");
                writeUtf8(gaiConf, base + "precedence ::ffff:0:0/96  100\n");
                logLine("etc identity: /etc/gai.conf -> ipv4-first");
            }
            chmod644(gaiConf);
            syncDynamicResolvConf(files, null);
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
        String safe = LogSecretRedactor.redact(String.valueOf(s));
        log(safe);
        try { android.util.Log.i("WhaleLog", safe); } catch (Throwable ignored) { }
    }

    private static String now() {
        return new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(new Date());
    }

    private void log(String s) {
        File f = logFile;
        if (f == null) return;
        String safe = LogSecretRedactor.redact(String.valueOf(s));
        String line = "[" + now() + "] " + safe + "\n";
        try {
            ShellRuntimeGuards.rotateLogIfNeeded(f, CONTAINER_LOG_MAX_BYTES);
            try (java.io.FileOutputStream out = new java.io.FileOutputStream(f, true)) {
                out.write(line.getBytes("UTF-8"));
            }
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
        // 2026-12-18（P0-2）：与 boot() 一致，默认启用 PRoot seccomp 加速（80x 提速）；仅老内核降级标记存在时关闭
        if (ShellRuntimeGuards.isSeccompFallbackEnabled(files)) {
            pb.environment().put("PROOT_NO_SECCOMP", "1");
        } else {
            pb.environment().remove("PROOT_NO_SECCOMP");
        }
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
                // ★ Q1 保护清单：绝不把独立常驻核心（--whale-standalone-agent）、网关、绑定 worker、健康写入器误杀成旧 QQ 残留
                if (!cmd.contains("--whale-binding-worker")
                        && !cmd.contains("--whale-health-writer")
                        && !cmd.contains("--whale-standalone-agent")
                        && !cmd.contains("openai-gateway-host.mjs")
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
            // ★ Q1 保护清单：与 hasStaleBotOrAgent 严格一致，绝不误杀独立常驻主核心（--whale-standalone-agent）与网关
            if (!cmd.contains("--whale-binding-worker")
                    && !cmd.contains("--whale-health-writer")
                    && !cmd.contains("--whale-standalone-agent")
                    && !cmd.contains("openai-gateway-host.mjs")
                    && (cmd.contains("container-bot.mjs") || cmd.contains("agent-app/src/server.js"))) {
                // ★ 2026-11-29 修复「点启动/获取二维码时 bot 被自己杀掉」：
                //   purgeStale() 原来按 cmdline 全文认人，连**正在跑的那一代**也会被杀（现场 rc=137）。
                //   现在排除本次句柄持有的 pid 及其 proot 祖先，只清真正的上一代残留。
                Process cur = botProc;
                if (cur != null && cur.isAlive()) {
                    int curPid = (int) pidOf(cur);
                    if (curPid > 0 && (pid == curPid || isAncestorOf(pid, curPid))) continue;
                }
                // P1-3 双重防误杀：同时保护活跃的常驻 agentProc 与容器主 bootProcess 及其 proot 祖先
                Process curAgent = agentProc;
                if (curAgent != null && curAgent.isAlive()) {
                    int apid = (int) pidOf(curAgent);
                    if (apid > 0 && (pid == apid || isAncestorOf(pid, apid))) continue;
                }
                Process curContainer = proc;
                if (curContainer != null && curContainer.isAlive()) {
                    int cpid = (int) pidOf(curContainer);
                    if (cpid > 0 && (pid == cpid || isAncestorOf(pid, cpid))) continue;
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
