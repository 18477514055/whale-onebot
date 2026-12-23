package com.whaleonebot;

import android.content.Context;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Shared local / health.exportBundle brief. Same projection as the full evidence ZIP, including
 * android-events-*. No raw configuration, HTTP bodies, chat, or error messages: token, password,
 * secret, apikey and cookie are excluded fields, not a best-effort "***" textual substitution.
 */
public final class HealthBundle {
    // Leave room for coverage + notes below RemoteHostDispatcher's 180,000 character frame.
    private static final int MAX_EVENTS_BYTES = 96 * 1024;
    private static final int MAX_LOG_BYTES = 32 * 1024;
    private static final Pattern SUFFIX = Pattern.compile("-(?:[0-9]{8}|anon-[0-9a-f]+)\\.jsonl$");

    private HealthBundle() { }

    public static File exportDir(Context ctx, File files) {
        try {
            File ext = ctx == null ? null : ctx.getExternalFilesDir(null);
            if (ext != null) return new File(ext, "diagnostics");
        } catch (RuntimeException ignored) { }
        return new File(files, "diagnostics");
    }

    static File checkedDir(Context ctx, File files) throws IOException {
        File dir = exportDir(ctx, files);
        if (Files.isSymbolicLink(dir.toPath()) || (!dir.isDirectory() && !dir.mkdirs())) throw new IOException("diagnostics unavailable");
        return dir;
    }

    public static File export(Context ctx, File files) { return export(ctx, files, 1); }
    public static File export(Context ctx, File files, int rangeDays) { return export(ctx, files, rangeDays, ""); }

    public static File export(Context ctx, File files, int rangeDays, String slotId) {
        if (files == null) return null;
        File temp = null;
        try {
            int days = days(rangeDays);
            String text = generate(ctx, files, days, slotId);
            File dir = checkedDir(ctx, files);
            String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date());
            temp = File.createTempFile("health-bundle-" + days + "d-" + stamp + "-", ".part", dir);
            try (FileOutputStream out = new FileOutputStream(temp)) { out.write(text.getBytes(StandardCharsets.UTF_8)); }
            File result = new File(dir, temp.getName().replace(".part", ".txt"));
            Files.move(temp.toPath(), result.toPath());
            return result;
        } catch (Exception ignored) { return null; }
        finally { if (temp != null) temp.delete(); }
    }

    private static int days(int value) { return Math.max(1, Math.min(30, value)); }

    private static String generate(Context ctx, File files, int days, String slotId) throws Exception {
        long now = System.currentTimeMillis();
        return EvidenceBundle.quick(ctx, files, now - days * 86_400_000L, now, slotId);
    }

    public static String exportText(Context ctx, File files, int rangeDays) {
        return exportText(ctx, files, rangeDays, "");
    }

    public static String exportText(Context ctx, File files, int rangeDays, String slotId) {
        try { return generate(ctx, files, days(rangeDays), slotId); }
        catch (Exception ignored) { return "快报生成失败：所选实例或诊断数据不可用。\n"; }
    }

    /** Reserve space for each family so traffic cannot displace events or annotations. */
    static final class Brief {
        private final StringBuilder lines = new StringBuilder();
        private final Map<String, Integer> used = new HashMap<>();
        private final Map<String, Long> observations = new LinkedHashMap<>();
        private int logBytes, eventBytes;
        private long omitted;

        void observe(String source, String code) {
            if (!source.startsWith("health/events-")) return;
            switch (code) {
                case "LOGIN_OK": case "ONEBOT_READY": case "LOGIN_SAMPLE": case "LOGIN_OBSERVATION_END":
                case "KICKED_OFFLINE": case "TOKEN_EXPIRED":
                case "OUTBOUND_FAIL": case "OUTBOUND_BLOCKED": case "WRITER_DEGRADED":
                    observations.put(code, observations.getOrDefault(code, 0L) + 1);
            }
        }

        boolean add(String source, long line, boolean log, byte[] bytes) {
            String family = SUFFIX.matcher(source).replaceFirst("");
            String tag = source + ":" + line + " ";
            int size = tag.length() + bytes.length;
            int prev = used.getOrDefault(family, 0);
            if (prev + size > (log ? 4096 : 9216) || (log ? logBytes + size > MAX_LOG_BYTES : eventBytes + size > MAX_EVENTS_BYTES)) {
                omitted++;
                return false;
            }
            if (log) logBytes += size; else eventBytes += size;
            used.put(family, prev + size);
            lines.append(tag).append(new String(bytes, StandardCharsets.UTF_8));
            return true;
        }

        String finish(Map<String, Object> index, List<Map<String, Object>> coverage) {
            List<Map<String, Object>> entries = new ArrayList<>();
            int room = 40000;
            for (Map<String, Object> item : coverage) {
                int size = EvidenceRedactor.json(item).length() + 1;
                if (size > room) break;
                entries.add(item);
                room -= size;
            }
            index.put("coverage", entries);
            return "=== Whale OneBot · 诊断快报（不是完整证据包）===\n"
                    + "仅本地可读档案的匿名字段与可辨识原文。旧记录中 code 不等于平台返回，inferred 仅为历史推断；人证与机器记录分开，摘要可能重复。\n"
                    + "容器事件轨关键码行数（安全过滤后、摘录前；非事故数或在线证明）：" + EvidenceRedactor.json(observations) + "\n"
                    + "按实际时刻筛选，按源文件顺序摘录。事件/分钟/摘要合计上限 96 KiB（每类 9 KiB），日志合计 32 KiB（每文件 4 KiB）。\n"
                    + "因快报上限省略 " + omitted + " 行（brief_limit），省略覆盖表 " + (coverage.size() - entries.size()) + " 项；完整范围与逐行缺口请在本机导出 ZIP。\n"
                    + "未读取配置原文、实时接口、独立核心 SQLite 或自由文本备注。无时间、未知模板与混合风险行不外发。\n"
                    + "覆盖：lines 扫描，kept 摘录，filteredFields 省略或匿名化字段，reasons 分原因行数，missing 缺失，时间为 Unix 毫秒。\n"
                    + EvidenceRedactor.json(index) + "\n\n" + lines;
        }
    }

    public static String describe(File f) {
        if (f == null) return "导出失败";
        long kb = Math.max(1L, f.length() / 1024L);
        return "已导出 " + f.getName() + "（" + kb + " KB）";
    }
}
