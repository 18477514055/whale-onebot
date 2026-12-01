package com.whaleonebot;

import android.content.Context;
import com.whaleonebot.ui.HealthArchiveEngine;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * [layer: shell-android] 升级版双轨整机诊断包导出（v1.2.26 · Q11 拍板）。
 *
 * <p>核心升级：
 * <ul>
 *   <li>支持按时间范围（24h / 3 天 / 7 天）聚合导出；</li>
 *   <li>基于双轨数据源：自动过滤旧版逐条收发噪音行，彻底告别 128 KB 尾部被群聊流水冲爆；</li>
 *   <li>内置稳定性统计总览、错误码观测与人工校准榜、跨平台与 AI 核心错误、人工标注原文与高频 1 分钟流量汇总；</li>
 *   <li>同时提供 {@link #exportText(Context, File, int)} 供远程 P2P RPC {@code health.exportBundle} 直接返回脱敏文本；</li>
 *   <li>坚守三条铁律：严格脱敏（绝不泄露 token/key/cookie）、有界读取、不编造推断。</li>
 * </ul>
 */
public final class HealthBundle {

    private static final int MAX_EVENTS_BYTES = 160 * 1024;
    private static final int MAX_TRAFFIC_BYTES = 24 * 1024;
    private static final int MAX_LOG_BYTES = 64 * 1024;
    private static final Pattern SECRET_LINE = Pattern.compile(
            "(?i)\"(token|password|passwd|secret|apikey|api_key|psk|skey|cookie)\"\\s*:\\s*\"[^\"]*\"");
    private static final Pattern SECRET_TOKEN = Pattern.compile(
            "(?i)(sk-[A-Za-z0-9_-]{12,}|Bearer\\s+[A-Za-z0-9._-]{12,})");

    private HealthBundle() { }

    /** 导出目录：优先外部私有目录（adb 可直接 pull），失败退回内部 files 目录。 */
    public static File exportDir(Context ctx, File files) {
        try {
            File ext = ctx == null ? null : ctx.getExternalFilesDir(null);
            if (ext != null) return new File(ext, "diagnostics");
        } catch (Throwable ignored) { }
        return new File(files, "diagnostics");
    }

    /** 兼容旧 2 参调用：默认导出最近 24 小时（1 天）双轨诊断包。 */
    public static File export(Context ctx, File files) {
        return export(ctx, files, 1);
    }

    /** 按指定天数（1 / 3 / 7 天）生成双轨整机诊断包并返回文件；异常返回 null。 */
    public static File export(Context ctx, File files, int rangeDays) {
        if (files == null) return null;
        int safeDays = rangeDays <= 0 ? 1 : Math.min(30, rangeDays);
        try {
            File dir = exportDir(ctx, files);
            if (!dir.isDirectory() && !dir.mkdirs()) return null;
            String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date());
            File out = new File(dir, "health-bundle-" + safeDays + "d-" + stamp + ".txt");
            String text = exportText(ctx, files, safeDays);
            FileOutputStream fos = new FileOutputStream(out, false);
            try {
                fos.write(text.getBytes(StandardCharsets.UTF_8));
                fos.flush();
            } finally {
                try { fos.close(); } catch (Throwable ignored) { }
            }
            try { out.setReadable(true, false); } catch (Throwable ignored) { }
            return out;
        } catch (Throwable ignored) {
            return null;
        }
    }

    /** 生成脱敏双轨诊断文本（供本机写文件与远程 P2P RPC 共用）。 */
    public static String exportText(Context ctx, File files, int rangeDays) {
        int safeDays = rangeDays <= 0 ? 1 : Math.min(30, rangeDays);
        long now = System.currentTimeMillis();
        StringBuilder sb = new StringBuilder(64 * 1024);
        sb.append("=== Whale OneBot 双轨整机诊断包（v1.2.26 · 最近 ").append(safeDays).append(" 天）===\n");
        sb.append("生成时间: ").append(new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(new Date(now))).append('\n');
        sb.append("说明: 已采用双轨数据源（高价值事故流与高频流量物理隔离），彻底避免群聊收发流水冲爆尾部。\n");
        sb.append("说明: 已对 token/secret/apikey/cookie 自动脱敏；读不到的文件会写明路径与原因，绝不编造推断。\n\n");

        if (files == null) {
            sb.append("读不到: files 目录为空\n");
            return sb.toString();
        }

        File qqState = new File(files, "rootfs/opt/whale/qq-state");
        File healthDir = new File(qqState, "health");

        // 0) 双轨稳定性统计总览 + 错误码观测与人工校准榜 + 近期聚合事故
        sb.append("--- [0] 稳定性统计总览、错误码观测榜与近期事故 ---\n");
        try {
            HealthArchiveEngine.Report rep = HealthArchiveEngine.loadFromDir(healthDir, safeDays, now);
            sb.append(HealthArchiveEngine.formatBundleSummary(rep)).append('\n');
        } catch (Throwable t) {
            sb.append("统计聚合异常: ").append(String.valueOf(t)).append('\n');
        }

        // 1) bot.json（脱敏后）
        File botJson = new File(qqState, "bot.json");
        sb.append("--- [1] bot.json（已脱敏）---\n");
        String botRaw = readTail(botJson, 32 * 1024);
        if (botRaw == null) {
            sb.append("读不到: ").append(botJson.getAbsolutePath()).append(" 不存在或不可读\n");
        } else {
            sb.append(redact(botRaw)).append('\n');
        }

        // 2) 高价值健康事件流（容器 events-* / Android android-events-* / Agent agent-events-*，自动过滤收发噪音）
        sb.append("\n--- [2] 高价值事故事件流（已滤除收发噪音，最近 ").append(safeDays).append(" 天，上限 160KB/轨）---\n");
        appendFilteredHighValueEvents(sb, healthDir, "events-", safeDays, now);
        appendFilteredHighValueEvents(sb, healthDir, "android-events-", safeDays, now);
        appendFilteredHighValueEvents(sb, healthDir, "agent-events-", safeDays, now);

        // 2b) 人工标注校准记录 + 高频 1 分钟流量汇总尾部
        sb.append("\n--- [2b] 人工标注校准 annotations.jsonl ---\n");
        String annRaw = readTail(new File(healthDir, "annotations.jsonl"), 32 * 1024);
        sb.append(annRaw == null ? "（暂无人工标注）\n" : redact(annRaw));
        sb.append("\n--- [2c] 高频收发 1 分钟汇总 traffic-*.jsonl（尾部 24KB）---\n");
        appendLatestRaw(sb, healthDir, "traffic-", MAX_TRAFFIC_BYTES);

        // 2d) 聊天与 AI 执行错误汇总（来自改造后 incident-pilot.sqlite，含三层 cause 真因，Q7 拍板）
        sb.append("\n--- [2d] 聊天与 AI 执行错误汇总（来自 incident-pilot · 最近 ").append(safeDays).append(" 天）---\n");
        try {
            int port = readAgentConsolePort(files);
            String groupedJson = fetchLocalHttp(
                    "http://127.0.0.1:" + port + "/api/incidents/grouped?days=" + safeDays + "&limit=30",
                    2500);
            sb.append(redact(HealthArchiveEngine.formatChatIncidentsForBundle(groupedJson)));
        } catch (Throwable t) {
            sb.append("读取聊天错误库失败（不影响其它段落）：").append(String.valueOf(t)).append('\n');
        }

        // 3) 阈值与保活模式配置
        File cfg = new File(qqState, "health-config.json");
        sb.append("\n--- [3] 保活与监测配置 health-config.json ---\n");
        String cfgRaw = readTail(cfg, 8192);
        sb.append(cfgRaw == null ? "读不到（未自定义配置，使用有限模式默认参数）\n" : redact(cfgRaw) + "\n");

        // 4) 日志尾部
        sb.append("\n--- [4] bot.log 尾部 ---\n");
        String botLog = readTail(new File(qqState, "bot.log"), MAX_LOG_BYTES);
        sb.append(botLog == null ? "读不到 bot.log\n" : redact(botLog));
        sb.append("\n--- [5] container.log 尾部 ---\n");
        String cLog = readTail(new File(files, "logs/container.log"), MAX_LOG_BYTES);
        sb.append(cLog == null ? "读不到 logs/container.log\n" : redact(cLog));
        sb.append('\n');

        // 5) 保活自检（导出瞬间）
        sb.append("\n--- [6] 保活自检（导出瞬间）---\n");
        try {
            com.whaleonebot.ui.KeepAliveInspector.Summary s =
                    com.whaleonebot.ui.KeepAliveInspector.inspect(ctx);
            if (s == null) {
                sb.append("自检不可用（ctx 为空）\n");
            } else {
                sb.append("得分 ").append(s.score).append(" · ").append(s.passedCount)
                        .append('/').append(s.totalCount).append(" · ").append(s.badge).append('\n');
                for (com.whaleonebot.ui.KeepAliveInspector.CheckItem it : s.items) {
                    sb.append("  [").append(it.ok ? "OK" : "NG").append("] ")
                            .append(it.key).append(" — ").append(it.title)
                            .append(it.ok ? "" : (" 原因: " + it.detail)).append('\n');
                }
            }
        } catch (Throwable t) {
            sb.append("自检抛错: ").append(String.valueOf(t)).append('\n');
        }
        return sb.toString();
    }

    private static void appendFilteredHighValueEvents(StringBuilder sb, File healthDir, String prefix, int rangeDays, long nowMs) {
        File[] list = healthDir == null ? null : healthDir.listFiles();
        List<File> matched = new ArrayList<File>();
        String minDay = new SimpleDateFormat("yyyyMMdd", Locale.US).format(new Date(nowMs - (long) (rangeDays - 1) * 86_400_000L));
        if (list != null) {
            Arrays.sort(list, new Comparator<File>() {
                @Override public int compare(File a, File b) { return a.getName().compareTo(b.getName()); }
            });
            for (File f : list) {
                if (f == null || !f.isFile()) continue;
                String n = f.getName();
                if (!n.startsWith(prefix) || !n.endsWith(".jsonl")) continue;
                if (n.startsWith("android-events-") != prefix.startsWith("android-")) continue;
                if (n.startsWith("agent-events-") != prefix.startsWith("agent-")) continue;
                int dot = n.lastIndexOf('.');
                if (dot >= 8) {
                    String dk = n.substring(dot - 8, dot);
                    if (dk.matches("\\d{8}") && dk.compareTo(minDay) < 0) continue;
                }
                matched.add(f);
            }
        }
        if (matched.isEmpty()) {
            sb.append("\n# (无 ").append(prefix).append("*.jsonl)\n");
            return;
        }
        List<String> kept = new ArrayList<String>();
        int skippedNoise = 0;
        for (File f : matched) {
            try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) {
                    if (line.length() < 10) continue;
                    if (isNoiseLine(line)) { skippedNoise++; continue; }
                    kept.add(redact(line));
                }
            } catch (Throwable ignored) { }
        }
        sb.append("\n# ").append(prefix).append("*.jsonl（").append(matched.size()).append(" 个文件 · 高价值 ")
                .append(kept.size()).append(" 条 · 已滤除收发/采样噪音 ").append(skippedNoise).append(" 条）\n");
        int bytes = 0;
        List<String> tail = new ArrayList<String>();
        for (int i = kept.size() - 1; i >= 0; i--) {
            String ln = kept.get(i);
            int b = ln.length() + 1;
            if (bytes + b > MAX_EVENTS_BYTES) break;
            tail.add(ln);
            bytes += b;
        }
        for (int i = tail.size() - 1; i >= 0; i--) {
            sb.append(tail.get(i)).append('\n');
        }
    }

    private static void appendLatestRaw(StringBuilder sb, File healthDir, String prefix, int maxBytes) {
        File[] list = healthDir == null ? null : healthDir.listFiles();
        File best = null;
        long bestMs = Long.MIN_VALUE;
        if (list != null) {
            for (File f : list) {
                if (f == null || !f.isFile()) continue;
                String n = f.getName();
                if (!n.startsWith(prefix) || !n.endsWith(".jsonl")) continue;
                long ms = f.lastModified();
                if (ms >= bestMs) { bestMs = ms; best = f; }
            }
        }
        if (best == null) {
            sb.append("（暂无 ").append(prefix).append("*.jsonl）\n");
            return;
        }
        sb.append("# ").append(best.getName()).append('\n');
        String raw = readTail(best, maxBytes);
        sb.append(raw == null ? "读不到\n" : redact(raw));
        if (raw != null && !raw.endsWith("\n")) sb.append('\n');
    }

    private static boolean isNoiseLine(String line) {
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

    private static int readAgentConsolePort(File files) {
        if (files == null) return 41907;
        try {
            File cfg = new File(files, "rootfs/agent/data/config.json");
            String text = readTail(cfg, 64 * 1024);
            if (text != null) {
                org.json.JSONObject root = new org.json.JSONObject(text);
                org.json.JSONObject srv = root.optJSONObject("server");
                int p = srv != null ? srv.optInt("port", 41907) : 41907;
                if (p >= 1024 && p <= 65535) return p;
            }
        } catch (Throwable ignored) { }
        return 41907;
    }

    private static String fetchLocalHttp(String urlStr, int timeoutMs) {
        java.net.HttpURLConnection conn = null;
        try {
            conn = (java.net.HttpURLConnection) new java.net.URL(urlStr).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            int code = conn.getResponseCode();
            if (code != 200) return null;
            try (java.io.InputStream is = conn.getInputStream();
                 java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream()) {
                byte[] buf = new byte[4096];
                int n;
                int total = 0;
                while ((n = is.read(buf)) > 0) {
                    bos.write(buf, 0, n);
                    total += n;
                    if (total > 128 * 1024) break;
                }
                return new String(bos.toByteArray(), StandardCharsets.UTF_8);
            }
        } catch (Throwable ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String redact(String raw) {
        if (raw == null) return "";
        String s = SECRET_LINE.matcher(raw).replaceAll("\"$1\":\"***\"");
        return SECRET_TOKEN.matcher(s).replaceAll("***");
    }

    /** 读文件尾部（最多 maxBytes）；不存在/不可读返回 null（不返回空串，避免与“空文件”混淆）。 */
    private static String readTail(File f, int maxBytes) {
        if (f == null || !f.isFile() || f.length() <= 0) return null;
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r")) {
            long len = raf.length();
            int take = (int) Math.min(len, maxBytes);
            raf.seek(len - take);
            byte[] buf = new byte[take];
            raf.readFully(buf);
            String s = new String(buf, StandardCharsets.UTF_8);
            if (take < len) {
                int nl = s.indexOf('\n');
                if (nl > 0) s = s.substring(nl + 1);   // 丢掉被截断的首行
                s = "…(仅显示尾部 " + take + " 字节，全文 " + len + " 字节)\n" + s;
            }
            return s;
        } catch (Throwable t) {
            return null;
        }
    }

    /** 供 UI 展示的简短结果。 */
    public static String describe(File f) {
        if (f == null) return "导出失败";
        long kb = Math.max(1L, f.length() / 1024L);
        return "已导出 " + f.getName() + "（" + kb + " KB）";
    }
}
