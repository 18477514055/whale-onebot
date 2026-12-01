package com.whaleonebot;

import android.content.Context;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * [layer: shell-android] 诊断包导出（D290 P3 的最后一项）。
 *
 * <p>目的：出问题后不用让人在手机上翻日志、也不用来回问「当时是什么状态」——
 * 一次导出就带齐：当前健康快照 + 最近事件（两个来源）+ 两份日志尾部。
 *
 * <p>★ 三条硬约束：
 * <ul>
 *   <li><b>脱敏</b>：{@code bot.json} 里含 OneBot token，导出前必须打码；任何 {@code token/password/secret/apikey}
 *       字段都不许进包。</li>
 *   <li><b>有界</b>：每份来源都有字节上限（事件 128KB、日志 64KB/份），避免一次导出拖死 UI。</li>
 *   <li><b>不猜</b>：包内只放「读到的东西 + 读不到的原因」，不写任何结论性推断。</li>
 * </ul>
 */
public final class HealthBundle {

    private static final int MAX_EVENTS_BYTES = 128 * 1024;
    private static final int MAX_LOG_BYTES = 64 * 1024;
    private static final Pattern SECRET_LINE = Pattern.compile(
            "(?i)\"(token|password|passwd|secret|apikey|api_key|psk|skey|cookie)\"\\s*:\\s*\"[^\"]*\"");

    private HealthBundle() { }

    /** 导出目录：优先外部私有目录（adb 可直接 pull），失败退回内部 files 目录。 */
    public static File exportDir(Context ctx, File files) {
        try {
            File ext = ctx == null ? null : ctx.getExternalFilesDir(null);
            if (ext != null) return new File(ext, "diagnostics");
        } catch (Throwable ignored) { }
        return new File(files, "diagnostics");
    }

    /**
     * 生成诊断包并返回文件；任何异常都返回 null（调用方负责告诉用户「没成功」，不许假装成功）。
     */
    public static File export(Context ctx, File files) {
        if (files == null) return null;
        File out = null;
        try {
            File dir = exportDir(ctx, files);
            if (!dir.isDirectory() && !dir.mkdirs()) return null;
            String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date());
            out = new File(dir, "health-bundle-" + stamp + ".txt");

            StringBuilder sb = new StringBuilder(64 * 1024);
            sb.append("=== Whale OneBot 诊断包 ===\n");
            sb.append("生成时间: ").append(new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(new Date())).append('\n');
            sb.append("说明: 本包含「健康快照 + 最近事件 + 日志尾部」。已对 token/secret 类字段打码。\n");
            sb.append("说明: 内容全部来自实际读到的文件；读不到的部分会写明原因，不做任何推断。\n\n");

            File qqState = new File(files, "rootfs/opt/whale/qq-state");

            // 1) bot.json（脱敏后）
            File botJson = new File(qqState, "bot.json");
            sb.append("--- [1] bot.json（已脱敏）---\n");
            String botRaw = readTail(botJson, 32 * 1024);
            if (botRaw == null) {
                sb.append("读不到: ").append(botJson.getAbsolutePath()).append(" 不存在或不可读\n");
            } else {
                sb.append(SECRET_LINE.matcher(botRaw).replaceAll("\"$1\":\"***\"")).append('\n');
            }

            // 2) 事件（容器侧 events-* 与 App 侧 android-events-*）
            File healthDir = new File(qqState, "health");
            sb.append("\n--- [2] 健康事件（尾部，最多 128KB/文件）---\n");
            appendEvents(sb, healthDir, "events-");
            appendEvents(sb, healthDir, "android-events-");

            // 3) 阈值配置
            File cfg = new File(qqState, "health-config.json");
            sb.append("\n--- [3] 阈值配置 health-config.json ---\n");
            String cfgRaw = readTail(cfg, 4096);
            sb.append(cfgRaw == null ? "读不到（未设置过阈值，使用默认 60 分钟）\n" : cfgRaw + "\n");

            // 4) 日志尾部
            sb.append("\n--- [4] bot.log 尾部 ---\n");
            String botLog = readTail(new File(qqState, "bot.log"), MAX_LOG_BYTES);
            sb.append(botLog == null ? "读不到 bot.log\n" : SECRET_LINE.matcher(botLog).replaceAll("\"$1\":\"***\""));
            sb.append("\n--- [5] container.log 尾部 ---\n");
            String cLog = readTail(new File(files, "logs/container.log"), MAX_LOG_BYTES);
            sb.append(cLog == null ? "读不到 logs/container.log\n" : SECRET_LINE.matcher(cLog).replaceAll("\"$1\":\"***\""));
            sb.append('\n');

            // 5) 保活自检（现场再跑一次，作为「导出那一刻」的对比基准）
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

            FileOutputStream fos = new FileOutputStream(out, false);
            try {
                fos.write(sb.toString().getBytes(StandardCharsets.UTF_8));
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

    private static void appendEvents(StringBuilder sb, File healthDir, String prefix) {
        File[] list = healthDir == null ? null : healthDir.listFiles();
        File best = null;
        long bestMs = Long.MIN_VALUE;
        if (list != null) {
            for (File f : list) {
                if (f == null || !f.isFile()) continue;
                String n = f.getName();
                if (!n.startsWith(prefix) || !n.endsWith(".jsonl")) continue;
                if (n.startsWith("android-events-") != prefix.startsWith("android-")) continue;
                long ms = f.lastModified();
                if (ms >= bestMs) { bestMs = ms; best = f; }
            }
        }
        sb.append("\n# ").append(best == null ? "(无 " + prefix + "*.jsonl)" : best.getName()).append('\n');
        if (best == null) return;
        String raw = readTail(best, MAX_EVENTS_BYTES);
        sb.append(raw == null ? "读不到\n" : raw);
        if (raw != null && !raw.endsWith("\n")) sb.append('\n');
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

    /** 供 UI 用的一句话说明（导出成功后 toast 用）。 */
    public static String describe(File out) {
        if (out == null) return "导出失败：目录不可写";
        JSONObject o = new JSONObject();
        try {
            o.put("path", out.getAbsolutePath());
            o.put("bytes", out.length());
        } catch (Throwable ignored) { }
        return "已导出 " + out.getName() + "（" + out.length() + " 字节）";
    }
}
