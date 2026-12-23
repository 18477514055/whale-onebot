package com.whaleonebot.ui;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/** Local QQ observation only. Never infer the current login from the newest flow row. */
final class FlowWindowSelector {
    private static final int LIMIT = 4;
    private static final long QUARTER = 900000L;
    private static final String[] REQUIRED = {"effective", "groups", "peak", "p50", "p95", "p99"};
    private static final Pattern TRACK = Pattern.compile("flow-[0-9]{8}\\.jsonl");
    private static final Pattern LOGIN = Pattern.compile("login-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", Pattern.CASE_INSENSITIVE);

    enum State { CURRENT, NO_SEGMENT, ENDED, MISSING_MARKER, READ_ERROR, CHANGED }

    static final class Window {
        final long at, startMs;
        boolean complete;
        boolean overlap;
        private final Map<String, Object> snapshot;

        Window(long at, long startMs, Map<String, Object> snapshot) {
            this.at = at;
            this.startMs = startMs;
            this.snapshot = snapshot;
            complete = Boolean.FALSE.equals(snapshot.get("partial")) && startMs > 0 && at - startMs == QUARTER - 1
                    && number(snapshot.get("endMs")) == at + 1 && number(snapshot.get("minutes")) == 15
                    && number(snapshot.get("connectedMs")) == QUARTER && number(snapshot.get("dropped")) == 0
                    && number(snapshot.get("writeErrors")) == 0 && number(snapshot.get("unresolved")) == 0;
            for (String field : REQUIRED) if (number(snapshot.get(field)) < 0) complete = false;
        }

        String count(String key) {
            long value = number(snapshot.get(key));
            return value < 0 ? "—" : Long.toString(value);
        }
    }

    final State state;
    final long startedAt;
    final List<Window> windows = new ArrayList<>(LIMIT + 1);
    boolean incomplete, sawHistory, sawUnassigned;
    private final String segment;

    private FlowWindowSelector(State state) { this(state, "", 0); }

    private FlowWindowSelector(State state, String segment, long startedAt) {
        this.state = state;
        this.segment = segment;
        this.startedAt = startedAt;
    }

    static FlowWindowSelector read(File dir, long now) {
        File file = new File(dir, "login-segment.json");
        try {
            FlowWindowSelector result = marker(file, now);
            if (result.state != State.CURRENT) return result;
            File[] tracks = dir.listFiles((parent, name) -> TRACK.matcher(name).matches());
            if (tracks == null) return new FlowWindowSelector(State.READ_ERROR);
            Arrays.sort(tracks, (a, b) -> b.getName().compareTo(a.getName()));
            // The writer rolls by local tsWall day, not necessarily the reader's time zone.
            // UTC-12 is the earliest possible date. Do not rescan old sessions on a fresh login.
            String first = firstTrack(result.startedAt);
            for (File track : tracks) {
                if (track.getName().compareTo(first) < 0) break;
                result.scan(track, now);
                if (result.windows.size() == LIMIT) {
                    Window oldest = result.windows.get(LIMIT - 1);
                    first = firstTrack(oldest.startMs > 0 ? oldest.startMs : oldest.at);
                }
            }
            // The marker is replaced atomically on boot, login, logout and terminal events.
            FlowWindowSelector after = marker(file, now);
            if (after.state != State.CURRENT) return after;
            if (!after.segment.equals(result.segment) || after.startedAt != result.startedAt)
                return new FlowWindowSelector(State.CHANGED);
            return result;
        } catch (NoSuchFileException ex) {
            return new FlowWindowSelector(State.MISSING_MARKER);
        } catch (IOException | SecurityException | IllegalArgumentException | StackOverflowError ex) {
            return new FlowWindowSelector(State.READ_ERROR);
        }
    }

    private static String firstTrack(long at) {
        return "flow-" + Instant.ofEpochMilli(at).atOffset(ZoneOffset.ofHours(-12))
                .toLocalDate().format(DateTimeFormatter.BASIC_ISO_DATE) + ".jsonl";
    }

    private static BufferedReader open(File f) throws IOException {
        return new BufferedReader(new InputStreamReader(Files.newInputStream(f.toPath(), LinkOption.NOFOLLOW_LINKS),
                StandardCharsets.UTF_8.newDecoder()));
    }

    private static FlowWindowSelector marker(File file, long now) throws IOException {
        if (file.length() > 4096) throw new IOException("oversize marker");
        try (BufferedReader reader = open(file)) {
            Map<String, Object> m = BotConfigJson.asObject(BotConfigJson.parse(reader.readLine()));
            if (m == null || reader.readLine() != null) throw new IOException("invalid marker");
            Object id = m.get("loginSegmentId");
            long start = number(m.get("startedAt")), end = number(m.get("endedAt"));
            if ("".equals(id) && start == 0 && end == 0) return new FlowWindowSelector(State.NO_SEGMENT);
            if (!(id instanceof String) || !LOGIN.matcher((String) id).matches() || start <= 0 || start > now
                    || (end != 0 && (end < start || end > now))) throw new IOException("invalid login segment");
            if (end != 0) return new FlowWindowSelector(State.ENDED);
            return new FlowWindowSelector(State.CURRENT, (String) id, start);
        }
    }

    private void scan(File track, long now) {
        try (BufferedReader reader = open(track)) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isEmpty()) continue;
                // Do not allocate a JSON tree for every high-frequency detail record.
                if (!line.contains("FLOW_15M") && line.endsWith("}") && (line.contains("\"FLOW_STAGE\"")
                        || line.contains("\"FLOW_MINUTE\"") || line.contains("\"FLOW_WINDOW\""))) continue;
                try {
                    Map<String, Object> row = BotConfigJson.asObject(BotConfigJson.parse(line));
                    if (row == null || !row.containsKey("code")) incomplete = true;
                    else if ("FLOW_15M".equals(row.get("code"))) consider(row, now);
                } catch (IllegalArgumentException | StackOverflowError e) { incomplete = true; }
            }
        } catch (IOException | SecurityException e) { incomplete = true; }
    }

    private void consider(Map<String, Object> row, long now) {
        // Agent bootId differs from container bootId. Only loginSegmentId crosses that boundary.
        if (!("qq".equals(row.get("platform")) || "QQ".equals(row.get("platform")))
                || (row.containsKey("src") && !"agent".equals(row.get("src")))) return;
        Object id = row.get("loginSegmentId");
        if (!segment.equals(id)) {
            if (id instanceof String && LOGIN.matcher((String) id).matches()) sawHistory = true;
            else sawUnassigned = true;
            return;
        }
        Map<String, Object> snapshot = BotConfigJson.asObject(row.get("snapshot"));
        long at = number(row.get("tsWall"));
        if (snapshot == null || snapshot.isEmpty() || at < startedAt || at > now) { incomplete = true; return; }
        long start = number(snapshot.get("startMs"));
        if ((snapshot.containsKey("startMs") && (start < startedAt || start > at))
                || (snapshot.containsKey("endMs") && number(snapshot.get("endMs")) != at + 1)) {
            incomplete = true;
            return;
        }
        Window next = new Window(at, start, snapshot);
        for (Window other : windows) {
            if (start > 0 && other.startMs > 0 && start <= other.at && other.startMs <= at) {
                next.overlap = other.overlap = true;
                next.complete = other.complete = false;
            }
        }
        windows.add(next);
        windows.sort((a, b) -> Long.compare(b.at, a.at));
        if (windows.size() > LIMIT) windows.remove(LIMIT);
    }

    private static long number(Object raw) {
        if (!(raw instanceof BotConfigJson.Num)) return -1;
        try {
            long n = Long.parseLong(raw.toString());
            return n >= 0 && n <= 9007199254740991L ? n : -1;
        } catch (NumberFormatException e) { return -1; }
    }
}
