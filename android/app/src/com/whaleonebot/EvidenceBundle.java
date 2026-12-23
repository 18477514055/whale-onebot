package com.whaleonebot;

import android.content.Context;
import android.content.pm.PackageInfo;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.security.GeneralSecurityException;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/** On-device only. Select by record time, not day key, file mtime, or the UI's page limit. */
public final class EvidenceBundle {
    private static final int MAX_ROW = 256 * 1024;
    private static final String[] TRACKS = {"events", "android-events", "agent-events", "traffic", "monitor", "forensics", "flow"};
    private static final Pattern DATED = Pattern.compile("(events|android-events|agent-events|traffic|monitor|forensics|flow)-20[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])\\.jsonl");
    private static final String GUIDE =
            "本机诊断证据包 v1 · UTF-8。先读 index.json，再查各轨与 gaps.jsonl。\n"
            + "fromMs、toMs 为包含两端的 Unix 毫秒。逐行按 tsWall、at、capturedAt 等事件时刻选取；observedAt 是观察时间，tsMono 只在相同进程内可比。\n"
            + "按文件开始读取时的长度逐一取样，不是原子快照。首尾仅指保留行极值，空窗不等于无事发生；分钟/窗口统计按该行时刻整桶纳入，不按区间拆分。\n"
            + "health/ 为原始记录的字段白名单投影，_line 为源文件行号（从 1 起）；annotations 为人证，不是机器结论。cache/ 为旧摘要/最新快照，可能重复，不另计事故；_legacy 旧分类未核实。\n"
            + "src/source 表示来源，code/localCode 为记录中的码，不能当平台返回；sourceCode 单列。旧档缺来源、缺证据均未知；inferred 是历史推断。detail 只保留可辨识诊断原文。\n"
            + "anon- 前缀为包内同值别名，无映射表；不识别的码和引用也可为别名。bootId 是进程代次，loginSegmentId 是登录段，operationId 是操作，incidentId 是记录关联。\n"
            + "筛登录段时 _segmentScope=matched 表示明确相同；time_only 和全部纯文本日志仅时间窗重合，不证明同段。多平台按 platform 分列，缺失记未知。\n"
            + "first5m/last5m 仅统计请求区间首尾各 5 分钟内保留的记录行数，区间短于 10 分钟可能重叠，不能据此证明连续观测或在线。\n"
            + "筛段时 loginStartRows/terminalRows/observationEndRows 仅数事件轨同段起点、终态与观测结束行；未见终点不代表仍在线。LOGIN_SAMPLE 仅本地会话采样，不证明平台在线。\n"
            + "missing_resource/missing_operations 表示该分钟行缺少资源或操作统计，不代表数值为零；协议停止之后壳或核心的观测不能替代协议。\n"
            + "FLOW_MINUTE/FLOW_15M 的 snapshot.messageId 是计数；FLOW_STAGE、FLOW_WINDOW 是阶段/窗口。提交、协议返回、ID、回显及人证彼此独立，不推定送达。\n"
            + "logs/ 仅保留时间可判定的已知模板原行（标识匿名），ISO 含时区；container.log 无时区用导出设备时区。无时间戳的行不配时，记录缺口。\n"
            + "gaps.jsonl: source、line、through、count、reason。filtered_fields 为保留行剔除字段或码匿名化；terminal_text_filtered 为剔除终态风险文本、保留独立结构字段；mixed_risk、unsafe_log、no_safe_fields 整行不出。\n"
            + "no_timestamp、malformed_json、invalid_utf8、depth_limit、row_limit 为时间未知、坏行、编码、嵌套或单行超限（256 KiB）；不推定属于所选时段。\n"
            + "覆盖表 lines/kept 是扫描/保留数；out_of_range、different_segment 是范围排除；missing/unreadable/changed/read_error 为缺失、不可读、长度变化或中途失败。\n"
            + "不含聊天、凭据、媒体、提示词、配置原件、未识别自由文本、实时 HTTP 与独立核心 SQLite；版本和运行环境仅代表导出时。\n";

    private final File files, state;
    private final boolean primary;
    private final EvidenceRedactor redact;
    private final Map<String, Object> index = new LinkedHashMap<>();
    private final List<Map<String, Object>> coverage = new ArrayList<>();
    private final ZipOutputStream zip;
    private final OutputStream gaps;
    private final HealthBundle.Brief brief;
    private final byte[] chunk = new byte[16 * 1024];
    private final byte[] row = new byte[MAX_ROW];
    private final long from, to;
    private final boolean selection;
    private long loginStarts, terminalRows, observationEnds;

    public static File export(Context ctx, File files, long fromMs, long toMs, String slotId) {
        return export(ctx, files, fromMs, toMs, slotId, "");
    }

    /** No partial archive is exposed under a .zip name, including on close/write failure. */
    public static File export(Context ctx, File files, long fromMs, long toMs, String slotId, String loginSegmentId) {
        if (files == null || !files.isDirectory() || fromMs < 0 || fromMs > toMs) return null;
        File temp = null, gapFile = null;
        try {
            File dir = HealthBundle.checkedDir(ctx, files);
            temp = File.createTempFile("evidence-", ".part", dir);
            gapFile = File.createTempFile("evidence-gaps-", ".part", files);
            try (ZipOutputStream out = new ZipOutputStream(new BufferedOutputStream(new FileOutputStream(temp)))) {
                try (OutputStream gapOut = new BufferedOutputStream(new FileOutputStream(gapFile))) {
                    EvidenceBundle bundle = new EvidenceBundle(ctx, files, fromMs, toMs, slotId, loginSegmentId, out, gapOut, null);
                    bundle.scan();
                    bundle.entry("index.json", EvidenceRedactor.json(bundle.index) + "\n");
                    bundle.entry("README.txt", GUIDE);
                }
                out.putNextEntry(new ZipEntry("gaps.jsonl"));
                Files.copy(gapFile.toPath(), out);
                out.closeEntry();
            }
            File result = new File(dir, temp.getName().replace(".part", ".zip"));
            Files.move(temp.toPath(), result.toPath());
            return result;
        } catch (IOException | GeneralSecurityException | RuntimeException ignored) {
            return null;
        } finally {
            if (temp != null) temp.delete();
            if (gapFile != null) gapFile.delete();
        }
    }

    static String quick(Context ctx, File files, long from, long to, String slot) throws IOException, GeneralSecurityException {
        HealthBundle.Brief brief = new HealthBundle.Brief();
        EvidenceBundle bundle = new EvidenceBundle(ctx, files, from, to, slot, "", null, null, brief);
        bundle.scan();
        return brief.finish(bundle.index, bundle.coverage);
    }

    private EvidenceBundle(Context ctx, File base, long from, long to, String slot, String segment,
                           ZipOutputStream zip, OutputStream gaps, HealthBundle.Brief brief) throws IOException, GeneralSecurityException {
        primary = slot == null || slot.isEmpty();
        if (!primary && !slot.matches("[A-Za-z0-9_-]{1,64}")) throw new IOException("invalid slot");
        files = base.getCanonicalFile();
        state = new File(files, "rootfs/opt/whale/" + (primary ? "qq-state" : "qq-state-slots/" + slot));
        checkPath(state);
        if (!state.isDirectory()) throw new IOException("state unavailable");
        this.zip = zip;
        this.gaps = gaps;
        this.brief = brief;
        this.from = from;
        this.to = to;
        selection = segment != null && !segment.isEmpty();
        redact = new EvidenceRedactor(from, to, segment == null ? "" : segment);
        index.put("schema", 1);
        index.put("fromMs", from);
        index.put("toMs", to);
        index.put("generatedAt", System.currentTimeMillis());
        index.put("slot", primary ? "default" : redact.alias(slot));
        index.put("loginSegmentId", segment == null ? "" : redact.alias(segment));
        index.put("globalLogs", primary ? "default_instance_only" : "excluded");
        index.put("runtime", "android");
        index.put("timeZone", ZoneId.systemDefault().getId());
        index.put("appVersion", "unknown");
        if (ctx != null) {
            try {
                PackageInfo info = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
                index.put("appVersion", EvidenceRedactor.version(info.versionName));
                index.put("appVersionCode", info.getLongVersionCode());
                index.put("sdk", android.os.Build.VERSION.SDK_INT);
            } catch (Exception ignored) { }
        }
        index.put("coreVersion", coreVersion());
        index.put("rowLimitBytes", MAX_ROW);
        index.put("coverage", coverage);
    }

    private String coreVersion() {
        File pkg = new File(files, "rootfs/input/agent-app/package.json");
        try {
            checkPath(pkg);
            if (pkg.isFile() && pkg.length() <= MAX_ROW) {
                try (InputStream in = open(pkg)) {
                    ByteArrayOutputStream data = new ByteArrayOutputStream();
                    int n;
                    while ((n = in.read(chunk)) > 0) {
                        if (data.size() + n > MAX_ROW) return "unknown";
                        data.write(chunk, 0, n);
                    }
                    return EvidenceRedactor.version(EvidenceRedactor.parse(data.toString("UTF-8")).get("version"));
                }
            }
        } catch (IOException | EvidenceRedactor.Skip ignored) { }
        return "unknown";
    }

    private static InputStream open(File file) throws IOException {
        return Files.newInputStream(file.toPath(), LinkOption.NOFOLLOW_LINKS);
    }

    private void checkPath(File file) throws IOException {
        if (!file.getCanonicalFile().equals(file)) throw new IOException("redirected path");
        for (File p = file; !files.equals(p); p = p.getParentFile()) {
            if (p == null || Files.isSymbolicLink(p.toPath())) throw new IOException("outside instance");
        }
    }

    private void scan() throws IOException {
        File health = new File(state, "health");
        checkPath(health);
        File[] list = health.listFiles();
        if (list == null) status("health/", health.exists() ? "unreadable" : "missing");
        else {
            Arrays.sort(list);
            List<String> missing = new ArrayList<>(Arrays.asList(TRACKS));
            for (File file : list) {
                String name = file.getName();
                if (!name.endsWith(".jsonl") || name.equals("annotations.jsonl")) continue;
                Matcher m = DATED.matcher(name);
                if (m.matches()) missing.remove(m.group(1));
                else {
                    String track = "other";
                    for (String known : TRACKS) if (name.startsWith(known + "-")) track = known;
                    missing.remove(track);
                    name = track + "-" + redact.alias(name) + ".jsonl";
                }
                read(file, "health/" + name, false, false);
            }
            for (String track : missing) status("health/" + track + "-*.jsonl", "missing");
        }
        read(new File(health, "annotations.jsonl"), "health/annotations.jsonl", false, false);
        read(new File(state, "monitor-events.jsonl"), "cache/monitor-events.jsonl", false, false);
        read(new File(state, "forensics-latest.json"), "cache/forensics-latest.jsonl", false, true);
        for (String name : new String[]{"bot.log", "blackbox.log", "agent-standalone.log", "gateway.log"}) logs(state, name);
        if (primary) {
            logs(new File(files, "logs"), "container.log");
            File runtime = new File(files, "rootfs/qq-onebot/runtime");
            for (String name : new String[]{"agent-stdout.log", "agent-stderr.log", "bili-worker.log"}) logs(runtime, name);
        }
        if (selection) {
            index.put("loginStartRows", loginStarts);
            index.put("terminalRows", terminalRows);
            index.put("observationEndRows", observationEnds);
            index.put("endEvidence", terminalRows > 0 ? "terminal_record" : observationEnds > 0 ? "observation_end" : "unknown");
        }
    }

    private void logs(File dir, String name) throws IOException {
        File rotated = new File(dir, name + ".1");
        if (rotated.exists()) read(rotated, "logs/" + name + ".1", true, false);
        read(new File(dir, name), "logs/" + name, true, false);
    }

    private void status(String source, String status) {
        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("source", source);
        entry.put("status", status);
        coverage.add(entry);
    }

    private void entry(String name, String text) throws IOException {
        zip.putNextEntry(new ZipEntry(name));
        zip.write(text.getBytes(StandardCharsets.UTF_8));
        zip.closeEntry();
    }

    private void read(File file, String source, boolean log, boolean single) throws IOException {
        InputStream input;
        long length;
        try {
            checkPath(file);
            if (!file.isFile()) { status(source, file.exists() ? "unreadable" : "missing"); return; }
            length = file.length();
            input = open(file);
        } catch (IOException | SecurityException e) { status(source, "unreadable"); return; }
        Track track = new Track(source, log);
        String state = "ok";
        try (InputStream in = input) {
            if (zip != null) zip.putNextEntry(new ZipEntry(source));
            long remaining = length;
            int used = 0;
            while (remaining > 0) {
                int n;
                try { n = in.read(chunk, 0, (int) Math.min(remaining, chunk.length)); }
                catch (IOException e) { n = -1; }
                if (n <= 0) { state = "read_error"; break; }
                remaining -= n;
                for (int i = 0; i < n; i++) {
                    if (!single && chunk[i] == '\n') { track.line(used); used = 0; }
                    else if (used < MAX_ROW) row[used++] = chunk[i];
                    else used = MAX_ROW + 1;
                }
            }
            if (used > 0 && remaining == 0) track.line(used);
            if (remaining == 0 && file.length() != length) state = "changed";
            if (zip != null) zip.closeEntry();
        }
        track.finish(state);
    }

    private final class Track {
        final String source;
        final boolean log;
        final Map<String, Long> reasons = new LinkedHashMap<>();
        long lines, kept, first = Long.MAX_VALUE, last, timeOnly, filtered, gapStart, gapThrough, first5m, last5m;
        String gapReason;

        Track(String name, boolean isLog) { source = name; log = isLog; }

        void line(int size) throws IOException {
            lines++;
            if (size > MAX_ROW) { gap("row_limit"); return; }
            if (size > 0 && row[size - 1] == '\r') size--;
            String output;
            try {
                String text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(row, 0, size)).toString();
                output = redact.project(text, lines, source, log);
            } catch (CharacterCodingException e) { gap("invalid_utf8"); return; }
            catch (EvidenceRedactor.Skip e) { gap(e.reason); return; }
            if (brief != null) brief.observe(source, redact.eventCode);
            byte[] bytes = (output + "\n").getBytes(StandardCharsets.UTF_8);
            if (zip != null) zip.write(bytes);
            else if (!brief.add(source, lines, log, bytes)) { gap("brief_limit"); return; }
            kept++;
            if (redact.timeOnly) timeOnly++;
            if (selection && !redact.timeOnly && source.startsWith("health/events-")) {
                switch (redact.eventCode) {
                    case "LOGIN_OK": loginStarts++; break;
                    case "LOGIN_OBSERVATION_END": observationEnds++; break;
                    case "KICKED_OFFLINE": case "TOKEN_EXPIRED": terminalRows++; break;
                }
            }
            if (redact.at - from < 300000L) first5m++;
            if (to - redact.at <= 300000L) last5m++;
            first = Math.min(first, redact.at);
            last = Math.max(last, redact.at);
            if (redact.filtered > 0) {
                filtered += redact.filtered;
                gap(redact.terminalTextFiltered ? "terminal_text_filtered" : "filtered_fields");
            }
            if (redact.noResource) gap("missing_resource");
            if (redact.noOperations) gap("missing_operations");
        }

        void gap(String reason) throws IOException {
            reasons.put(reason, reasons.getOrDefault(reason, 0L) + 1);
            if (gaps == null || reason.equals("out_of_range") || reason.equals("different_segment")) return;
            if (!reason.equals(gapReason) || gapThrough + 1 != lines) {
                flushGap();
                gapStart = lines;
                gapReason = reason;
            }
            gapThrough = lines;
        }

        void flushGap() throws IOException {
            if (gapReason == null) return;
            String record = "{\"source\":\"" + source + "\",\"line\":" + gapStart + ",\"through\":" + gapThrough
                    + ",\"count\":" + (gapThrough - gapStart + 1) + ",\"reason\":\"" + gapReason + "\"}\n";
            gaps.write(record.getBytes(StandardCharsets.UTF_8));
        }

        void finish(String state) throws IOException {
            flushGap();
            Map<String, Object> summary = new LinkedHashMap<>();
            summary.put("source", source);
            summary.put("status", state);
            summary.put("lines", lines);
            summary.put("kept", kept);
            if (kept > 0) { summary.put("firstMs", first); summary.put("lastMs", last); }
            summary.put("timeOnly", timeOnly);
            summary.put("first5m", first5m);
            summary.put("last5m", last5m);
            summary.put("filteredFields", filtered);
            summary.put("reasons", reasons);
            coverage.add(summary);
        }
    }
}
