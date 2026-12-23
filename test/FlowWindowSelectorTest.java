package com.whaleonebot.ui;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Instant;

import static com.whaleonebot.ui.FlowWindowSelector.State;

/** Offline fixtures for the same selector used by the archive overview. */
public final class FlowWindowSelectorTest {
    private static final long DAY = 86400000L, Q = 900000L;
    private static final long START = Instant.parse("2026-12-18T03:00:00Z").toEpochMilli(), NOW = START + 2 * DAY;
    private static final String ID = "login-aaaaaaaa-1111-2222-3333-123456789abc";
    private static final String OLD = "login-bbbbbbbb-1111-2222-3333-123456789abc";
    private static final String TODAY = "flow-20261220.jsonl";

    private static void check(boolean condition, String reason) {
        if (!condition) throw new AssertionError(reason);
    }

    private static void write(File dir, String name, String data) throws IOException {
        Files.createDirectories(dir.toPath());
        Files.write(new File(dir, name).toPath(), data.getBytes(StandardCharsets.UTF_8));
    }

    private static void marker(File dir, String id, long start, long end) throws IOException {
        write(dir, "login-segment.json", "{\"bootId\":\"container\",\"loginSegmentId\":\"" + id
                + "\",\"startedAt\":" + start + ",\"endedAt\":" + end + "}");
    }

    private static String row(String platform, String id, long end, int count) {
        return "{\"code\":\"FLOW_15M\",\"src\":\"agent\",\"bootId\":\"agent\",\"tsWall\":" + (end - 1)
                + (platform == null ? "" : ",\"platform\":\"" + platform + "\"")
                + (id == null ? "" : ",\"loginSegmentId\":\"" + id + "\"")
                + ",\"snapshot\":{\"startMs\":" + (end - Q) + ",\"endMs\":" + end + ",\"effective\":" + count
                + ",\"groups\":1,\"peak\":1,\"p50\":0,\"p95\":1,\"p99\":1,\"unresolved\":0,\"dropped\":0,\"writeErrors\":0"
                + ",\"minutes\":15,\"connectedMs\":900000,\"partial\":false}}\n";
    }

    private static void excluded(File dir, State state) {
        FlowWindowSelector s = FlowWindowSelector.read(dir, NOW);
        check(s.state == state && s.windows.isEmpty(), "expected " + state + ", got " + s.state);
    }

    public static void main(String[] args) throws Exception {
        File dir = new File(args[0]);
        String noise = row("bilibili", ID, NOW, 0) + row("douyin", ID, NOW, 0) + row("qq", OLD, NOW, 90)
                + row("qq", "", NOW, 91) + row("qq", null, NOW, 92) + row(null, ID, NOW, 93)
                + row("qq", ID, NOW, 94).replace("FLOW_15M", "FLOW_MINUTE");
        write(dir, TODAY, noise + row("qq", ID, NOW, 8));
        excluded(dir, State.MISSING_MARKER);
        marker(dir, "", 0, 0);
        excluded(dir, State.NO_SEGMENT);
        marker(dir, ID, START, NOW);
        excluded(dir, State.ENDED);
        marker(dir, ID, NOW + 1, 0);
        excluded(dir, State.READ_ERROR);
        marker(dir, "null", START, 0);
        excluded(dir, State.READ_ERROR);
        write(dir, "login-segment.json", "{broken");
        excluded(dir, State.READ_ERROR);
        marker(dir, ID, START, 0);
        FlowWindowSelector current = FlowWindowSelector.read(dir, NOW);
        check(current.state == State.CURRENT && current.windows.size() == 1 && !current.incomplete
                && "8".equals(current.windows.get(0).count("effective")), "same-time platforms, no backfill");
        check(current.sawHistory && current.sawUnassigned, "history and unassigned separately reported");

        write(dir, "flow-20261219.jsonl", row("qq", OLD, NOW - DAY, 99));
        StringBuilder rows = new StringBuilder();
        for (int n : new int[]{2, 5, 3, 1, 4}) rows.append(row("qq", ID, START + n * Q, n));
        write(dir, "flow-20261218.jsonl", rows.toString());
        current = FlowWindowSelector.read(dir, NOW);
        check(current.windows.size() == 4 && !current.incomplete, "scan across intervening day");
        String[] expected = {"8", "5", "4", "3"};
        for (int n = 0; n < 4; n++) {
            FlowWindowSelector.Window w = current.windows.get(n);
            check(w.complete && expected[n].equals(w.count("effective")), "filter before top four " + n);
        }
        marker(dir, OLD, START, 0);
        current = FlowWindowSelector.read(dir, NOW);
        check(current.windows.size() == 2 && "90".equals(current.windows.get(0).count("effective")), "login switch");

        File coverage = new File(dir, "coverage");
        marker(coverage, ID, START, 0);
        String first = row("qq", ID, START + Q, 4);
        Files.createDirectory(new File(coverage, "flow-20261216.jsonl").toPath());
        write(coverage, "flow-20261217.jsonl", first);
        current = FlowWindowSelector.read(coverage, NOW);
        check(!current.incomplete && current.windows.size() == 1 && current.windows.get(0).complete,
                "earliest local day retained, pre-login days skipped");
        for (String key : new String[]{"dropped", "writeErrors", "unresolved"}) {
            write(coverage, "flow-20261217.jsonl", first.replace("\"" + key + "\":0", "\"" + key + "\":1"));
            check(!FlowWindowSelector.read(coverage, NOW).windows.get(0).complete, key);
        }
        for (String key : new String[]{"dropped", "writeErrors", "unresolved", "effective", "groups", "p99", "minutes", "connectedMs"}) {
            write(coverage, "flow-20261217.jsonl", first.replace("\"" + key + "\":", "\"unknown\":"));
            check(!FlowWindowSelector.read(coverage, NOW).windows.get(0).complete, "missing " + key);
        }
        write(coverage, "flow-20261217.jsonl", first + row("qq", ID, START + Q + 1, 7));
        current = FlowWindowSelector.read(coverage, NOW);
        check(current.windows.get(0).overlap && current.windows.get(1).overlap
                && !current.windows.get(0).complete && !current.windows.get(1).complete, "overlapping intervals");

        File legacy = new File(dir, "legacy");
        marker(legacy, ID, START, 0);
        write(legacy, TODAY, row("qq", null, NOW, 19) + row("bilibili", OLD, NOW, 8));
        current = FlowWindowSelector.read(legacy, NOW);
        check(!current.sawHistory && current.sawUnassigned && current.windows.isEmpty(), "no platform bleed into exclusions");
        write(legacy, TODAY, noise);
        current = FlowWindowSelector.read(legacy, NOW);
        check(current.state == State.CURRENT && current.windows.isEmpty() && !current.incomplete, "no applicable observations");
        String legacyRow = "{\"platform\":\"QQ\",\"loginSegmentId\":\"" + ID + "\",\"tsWall\":" + NOW
                + ",\"code\":\"FLOW_15M\",\"snapshot\":{\"groups\":0,\"effective\":\"private text\"}}\n";
        write(legacy, TODAY, legacyRow + row("qq", ID, NOW - Q, 1).replace("false", "true"));
        current = FlowWindowSelector.read(legacy, NOW);
        FlowWindowSelector.Window w = current.windows.get(0);
        check(!w.complete && !current.windows.get(1).complete && !current.incomplete, "partial and unknown coverage");
        check("0".equals(w.count("groups")) && "—".equals(w.count("effective")) && "—".equals(w.count("p95")), "missing vs zero");
        write(legacy, TODAY, "{broken\n" + row("qq", ID, START + 1, 66) + row("qq", ID, NOW + 2, 77)
                + row("qq", ID, NOW, 8) + "{\"code\":\"FLOW_15M\"");
        current = FlowWindowSelector.read(legacy, NOW);
        check(current.incomplete && current.windows.size() == 1 && "8".equals(current.windows.get(0).count("effective")),
                "corrupt, future, pre-login rows cannot hide readable samples");
        File failed = new File(dir, "failed");
        marker(failed, ID, START, 0);
        Files.createDirectory(new File(failed, TODAY).toPath());
        current = FlowWindowSelector.read(failed, NOW);
        check(current.incomplete && current.windows.isEmpty(), "read failure must not be called quiet");
        System.out.println("QQ flow: mixed platforms, login boundary, 3 day files, latest 4, legacy, read failures passed");
    }
}
