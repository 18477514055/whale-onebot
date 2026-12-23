package com.whaleonebot.ui;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.SeekableByteChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.StandardOpenOption;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/** 按需读取一个 QQ 登录段的两条本地分钟轨；不把阶段次数、回执和送达混为一谈。 */
final class SessionSignals {
    private static final Pattern LOGIN = Pattern.compile("login-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", Pattern.CASE_INSENSITIVE);
    private static final long MINUTE = 60000L, MIB = 1024L * 1024;
    private static final int MAX_BUCKETS = 12000, MAX_FILES = 10, MAX_LINE = 32768;
    // Only stage counters are additive. Runtime counters (including writer losses) are process gauges.
    private static final String[] FLOW = ("groupIn privateIn effective trigger modelStart modelReturn modelError toolError "
            + "ingressError runError submit protocolReturn protocolReject messageId sendError sendUnknown echo disconnected "
            + "historyStart history historyError historyDuplicatePage duplicate catchup pending leased held deferred oldestAgeMs "
            + "ingressPending ingressOldestMs lagMs rssBytes heapBytes dropped writeErrors unresolved").split(" ");
    private static final List<String> RESOURCE = Arrays.asList("fdSoftLimit", "rssBytes", "heapBytes", "loopP95Ms",
            "availableBytes", "pendingBatches", "writeErrors", "unconfirmedLines");
    private static final String[] TRAFFIC = ("inboundMessages inboundProcessed outboundAttempts outboundOk outboundFail "
            + "outboundBlocked acceptedWithoutReceipt fdCount memfdCount " + String.join(" ", RESOURCE)).split(" ");

    static List<String> read(File healthDir, String loginSegmentId, long startAt, long endAt) {
        if (healthDir == null || loginSegmentId == null || !LOGIN.matcher(loginSegmentId).matches()
                || startAt <= 0 || endAt <= startAt || endAt > 253402214400000L)
            return Collections.singletonList("登录段或时间边界不明，分钟轨缺测");
        List<String> lines = new ArrayList<>();
        lines.add("仅统计实测桶，— 表示缺测；返回不代表送达");
        new SessionSignals(false).collect(healthDir, loginSegmentId, startAt, endAt, lines);
        new SessionSignals(true).collect(healthDir, loginSegmentId, startAt, endAt, lines);
        return lines;
    }

    private final boolean flow;
    private final String[] keys;
    private final List<Bucket> buckets = new ArrayList<>();
    private final Map<String, Metric> metrics = new HashMap<>();
    private boolean damaged, limited, outside, conflict, duplicate, resourceGap, bootConflict;
    private String containerBoot;
    private int count, partial;
    private long remaining;

    private SessionSignals(boolean flow) {
        this.flow = flow;
        keys = flow ? FLOW : TRAFFIC;
        remaining = (flow ? 64 : 16) * MIB;
        for (String key : keys) metrics.put(key, new Metric());
    }

    private static String day(long time, int offsetHours) {
        return Instant.ofEpochMilli(time).atOffset(ZoneOffset.ofHours(offsetHours))
                .toLocalDate().format(DateTimeFormatter.BASIC_ISO_DATE);
    }

    private void collect(File dir, String id, long from, long to, List<String> lines) {
        String prefix = flow ? "flow-" : "traffic-";
        // Local rotation day may differ from the reader's time zone. Prefer the most recent evidence.
        String first = prefix + day(from, -12), last = prefix + day(to, 14) + ".jsonl";
        Pattern name = Pattern.compile(prefix + "[0-9]{8}\\.jsonl");
        try {
            File[] files = dir.listFiles((parent, n) -> name.matcher(n).matches()
                    && n.compareTo(first) >= 0 && n.compareTo(last) <= 0);
            if (files == null) damaged = true;
            else {
                Arrays.sort(files, Collections.reverseOrder());
                for (int i = 0; i < files.length; i++) {
                    if (i >= MAX_FILES || remaining <= 0 || buckets.size() >= MAX_BUCKETS) { limited = true; break; }
                    try { scan(files[i], id, from, to); }
                    catch (IOException | SecurityException e) { damaged = true; }
                }
            }
        } catch (SecurityException e) { damaged = true; }
        summarize(from, to, lines);
    }

    // Bound both I/O and individual lines, even for a corrupt file with no newlines. Never follow a symlink.
    private void scan(File file, String id, long from, long to) throws IOException {
        if (!Files.isRegularFile(file.toPath(), LinkOption.NOFOLLOW_LINKS)) { damaged = true; return; }
        try (SeekableByteChannel in = Files.newByteChannel(file.toPath(), StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)) {
            long size = in.size(), left = Math.min(size, remaining);
            boolean skip = size > left;
            if (skip) { limited = true; in.position(size - left); }
            remaining -= left;
            ByteBuffer buffer = ByteBuffer.allocate(16384);
            byte[] line = new byte[MAX_LINE];
            int length = 0;
            while (left > 0) {
                buffer.clear();
                buffer.limit((int) Math.min(buffer.capacity(), left));
                int bytes = in.read(buffer);
                if (bytes <= 0) { damaged = true; return; }
                left -= bytes;
                for (int i = 0; i < bytes; i++) {
                    byte b = buffer.get(i);
                    if (b == '\n') {
                        if (!skip && length > 0) consider(new String(line, 0, length, StandardCharsets.UTF_8), id, from, to);
                        if (buckets.size() >= MAX_BUCKETS) { limited = true; return; }
                        length = 0;
                        skip = false;
                    } else if (!skip) {
                        if (length == line.length) { damaged = skip = true; }
                        else line[length++] = b;
                    }
                }
            }
            if (!skip && length > 0) consider(new String(line, 0, length, StandardCharsets.UTF_8), id, from, to);
        }
    }

    private void consider(String line, String id, long from, long to) {
        if (line.indexOf('\uFFFD') >= 0) { damaged = true; return; }
        // Incident detail bursts can dwarf the minute track. Never add them or the 15-minute rollup.
        if (flow && !line.contains("FLOW_MINUTE") && line.endsWith("}") && (line.contains("\"FLOW_STAGE\"")
                || line.contains("\"FLOW_WINDOW\"") || line.contains("\"FLOW_15M\""))) return;
        Map<String, Object> r;
        try { r = BotConfigJson.asObject(BotConfigJson.parse(line)); }
        catch (IllegalArgumentException | StackOverflowError e) { damaged = true; return; }
        if (r == null || !(r.get("code") instanceof String)) { damaged = true; return; }
        if (!(flow ? "FLOW_MINUTE" : "TRAFFIC_MINUTE").equals(r.get("code")) || !id.equals(r.get("loginSegmentId"))) return;
        // Only the QQ container omits platform. Agent bootId is not the container bootId.
        if (!(flow ? "agent" : "container").equals(r.get("src"))
                || ((flow || r.containsKey("platform")) && !"qq".equals(r.get("platform")) && !"QQ".equals(r.get("platform")))
                || (r.containsKey("_segmentScope") && !"matched".equals(r.get("_segmentScope")))) return;
        Map<String, Object> s = flow ? BotConfigJson.asObject(r.get("snapshot")) : r;
        if (s == null) { damaged = true; return; }
        long start = number(s.get(flow ? "startMs" : "windowStartAt"));
        long end = number(s.get(flow ? "endMs" : "windowEndAt"));
        long span = end - start;
        boolean badSpan = flow ? span > MINUTE : (s.containsKey("coverageMs") && number(s.get("coverageMs")) != span)
                || (s.containsKey("startAt") && number(s.get("startAt")) != start);
        if (start <= 0 || span <= 0 || number(r.get("tsWall")) != (flow ? end - 1 : end) || badSpan) {
            damaged = true; return;
        }
        // A forced flush can postdate the observed offline time. Its counters cannot be prorated.
        if (start < from || end > to) { outside = true; return; }
        // A segment is minted by one container; the agent, in contrast, may restart within it.
        if (!flow && r.get("bootId") instanceof String && !"".equals(r.get("bootId"))) {
            if (containerBoot == null) containerBoot = (String) r.get("bootId");
            else if (!containerBoot.equals(r.get("bootId"))) bootConflict = true;
        }
        Map<String, Object> resource = flow ? s : BotConfigJson.asObject(r.get("resource"));
        Map<String, Object> results = BotConfigJson.asObject(r.get("operationResults"));
        Bucket b = new Bucket(start, end, keys.length);
        b.partial = !Boolean.FALSE.equals(s.get("partial")) || (flow
                ? span != MINUTE || number(s.get("connectedMs")) != span || number(s.get("unresolved")) != 0
                : !s.containsKey("coverageMs") || span < MINUTE || span > 90000);
        b.resourceGap = resource == null || Boolean.TRUE.equals(resource.get(flow ? "resourceGap" : "partial"));
        for (int i = 0; i < keys.length; i++) {
            String key = keys[i];
            Object raw = s.get(key);
            if (!flow && "acceptedWithoutReceipt".equals(key)) {
                // operationResults is sparse; absent map is legacy/unknown, empty map is measured.
                if (results != null && !results.containsKey(key)) { b.values[i] = 0; continue; }
                raw = results == null ? null : results.get(key);
            } else if (!flow && RESOURCE.contains(key)) raw = resource == null ? null : resource.get(key);
            b.values[i] = number(raw);
        }
        buckets.add(b);
    }

    private static long number(Object raw) {
        if (!(raw instanceof BotConfigJson.Num)) return -1;
        String text = raw.toString();
        if (text.length() > 16 || text.charAt(0) < '0' || (text.length() > 1 && text.charAt(0) == '0')) return -1;
        try {
            long n = Long.parseLong(text);
            return n <= 9007199254740991L ? n : -1;
        } catch (NumberFormatException e) { return -1; }
    }

    private static final class Bucket {
        final long start, end;
        final long[] values;
        boolean partial, resourceGap;
        Bucket(long start, long end, int length) {
            this.start = start; this.end = end; values = new long[length];
        }
        boolean same(Bucket b) {
            return start == b.start && end == b.end && partial == b.partial && resourceGap == b.resourceGap
                    && Arrays.equals(values, b.values);
        }
    }

    private static final class Metric {
        long first = -1, last = -1, max = -1, min = -1, sum;
        int seen;
        void add(long n) {
            if (n < 0) return;
            if (seen++ == 0) first = min = n;
            last = n;
            max = Math.max(max, n);
            min = Math.min(min, n);
            sum = sum < 0 || n > Long.MAX_VALUE - sum ? -1 : sum + n;
        }
    }

    private void summarize(long from, long to, List<String> lines) {
        if (bootConflict) { lines.add("协议进程冲突，未合并本段分钟轨"); return; }
        buckets.sort((a, b) -> Long.compare(a.start, b.start));
        long covered = 0, last = from, quiet = 0, lastIn = -1;
        for (int i = 0; i < buckets.size();) {
            Bucket b = buckets.get(i++);
            long end = b.end;
            boolean overlaps = false;
            // Discard the whole conflicting interval cluster, not whichever row happened to come last.
            while (i < buckets.size() && buckets.get(i).start < end) {
                Bucket other = buckets.get(i++);
                if (b.same(other)) duplicate = true;
                else overlaps = true;
                end = Math.max(end, other.end);
            }
            if (overlaps) { conflict = true; continue; }
            count++;
            if (b.partial) partial++;
            resourceGap |= b.resourceGap;
            covered += b.end - b.start;
            if (!flow) {
                lastIn = b.values[0];
                if (last != b.start || lastIn != 0) quiet = 0;
                if (lastIn == 0) quiet += b.end - b.start;
            }
            last = b.end;
            for (int k = 0; k < keys.length; k++) metrics.get(keys[k]).add(b.values[k]);
        }
        buckets.clear();
        long gap = to - from - covered;
        String title = flow ? "核心" : "协议";
        lines.add(title + (count == 0 ? "分钟轨缺测" : " " + count + " 桶" + (partial > 0 ? " · 不完整 " + partial : "")
                + (gap > 0 ? " · 缺测 " + duration(gap) : "")));
        if (outside || conflict || duplicate) lines.add((outside ? "越界桶已排除 " : "")
                + (conflict ? "重叠冲突已排除 " : "") + (duplicate ? "重复桶已去重" : ""));
        boolean missing = false;
        for (Metric m : metrics.values()) if (m.seen < count) missing = true;
        boolean loss = metrics.get("writeErrors").max > 0 || (flow && metrics.get("dropped").max > 0);
        if (limited || damaged || resourceGap || missing || loss) lines.add(("不完整：" + (limited ? "读取达限 " : "")
                + (damaged ? "损坏或不可读 " : "") + (loss ? "有写入异常 " : "")
                + (resourceGap ? "资源缺测" : missing ? "部分指标缺测" : "")).trim());
        if (count == 0) return;
        if (flow) {
            lines.add("群入 " + sum("groupIn") + " · 有效 " + sum("effective") + " · 私聊 " + sum("privateIn") + " · 触发 " + sum("trigger"));
            lines.add("模型启动 " + sum("modelStart") + " · 返回 " + sum("modelReturn") + " · 错误 " + sum("modelError"));
            lines.add("工具错误 " + sum("toolError") + " · 入口错 " + sum("ingressError") + " · 运行错 " + sum("runError"));
            lines.add("提交 " + sum("submit") + " · 返回 " + sum("protocolReturn") + " · 拒绝 " + sum("protocolReject") + " · 有消息号 " + sum("messageId"));
            lines.add("发送错误 " + sum("sendError") + "（其中未知 " + sum("sendUnknown") + "）· 回显 " + sum("echo"));
            lines.add("补拉 " + sum("historyStart") + " 次 · 历史 " + sum("history") + " 条 · 失败 " + sum("historyError"));
            lines.add("全重复页 " + sum("historyDuplicatePage") + " · 重复 " + sum("duplicate") + " · 较早 " + sum("catchup"));
            lines.add("队列峰值：待处理 " + peak("pending") + " · 占用 " + peak("leased") + " · 暂停 " + peak("held") + " · 延后 " + peak("deferred"));
            lines.add("最老 " + age("oldestAgeMs") + " · 入口积压峰 " + peak("ingressPending") + " · 最久 " + age("ingressOldestMs"));
            lines.add("核心断连 " + sum("disconnected") + " · 未决 " + sum("unresolved") + " · 循环延迟峰 " + peak("lagMs") + " ms");
            lines.add("核心写入累计峰：丢弃 " + peak("dropped") + " · 写错 " + peak("writeErrors"));
        } else {
            lines.add("入站 " + sum("inboundMessages") + " · 已处理 " + sum("inboundProcessed") + " · 出站尝试 " + sum("outboundAttempts"));
            lines.add("本地成功 " + sum("outboundOk") + " · 失败 " + sum("outboundFail") + " · 拦截 " + sum("outboundBlocked"));
            lines.add("无回执受理 " + sum("acceptedWithoutReceipt") + "（可与失败重合）");
            lines.add("末桶" + (lastIn < 0 ? "入站缺测" : lastIn > 0 ? "有入站" : "回溯连续零入站 " + duration(quiet))
                    + (last < to ? " · 尾缺 " + duration(to - last) : ""));
            lines.add("FD 首→末 " + ends("fdCount") + " · 峰 " + peak("fdCount") + " · 软限最低 " + min("fdSoftLimit"));
            lines.add("memfd 首→末 " + ends("memfdCount") + " · 峰 " + peak("memfdCount"));
            lines.add("循环 P95 峰 " + peak("loopP95Ms") + " ms · 磁盘最低 " + mib("availableBytes", true) + " MiB");
            lines.add("写入峰：待写批 " + peak("pendingBatches") + " · 未确认行 " + peak("unconfirmedLines") + " · 累计错 " + peak("writeErrors"));
        }
        lines.add(title + "内存峰 RSS / 堆 " + mib("rssBytes", false) + " / " + mib("heapBytes", false) + " MiB");
    }

    // A field missing in any participating bucket is not a trustworthy total, even if other rows contain 0.
    private String sum(String key) {
        Metric m = metrics.get(key);
        return m.sum < 0 || m.seen == 0 ? "—" : m.seen == count ? Long.toString(m.sum) : m.sum == 0 ? "—" : "≥" + m.sum;
    }
    private String peak(String key) { return value(metrics.get(key).max); }
    private String min(String key) { return value(metrics.get(key).min); }
    private String ends(String key) {
        Metric m = metrics.get(key);
        return m.seen == count ? m.first + "→" + m.last : "—";
    }
    private String age(String key) { return duration(metrics.get(key).max); }
    private String mib(String key, boolean minimum) {
        Metric m = metrics.get(key);
        long bytes = minimum ? m.min : m.max;
        return bytes > 0 && bytes < MIB ? "<1" : bytes < 0 ? "—" : Long.toString(bytes / MIB);
    }
    private static String value(long n) { return n < 0 ? "—" : Long.toString(n); }
    private static String duration(long ms) {
        if (ms < 0) return "—";
        if (ms < 1000) return ms + "毫秒";
        return (ms >= MINUTE ? ms / MINUTE + "分" : "") + ms / 1000 % 60 + "秒";
    }
}
