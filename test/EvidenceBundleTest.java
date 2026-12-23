package com.whaleonebot;

import com.whaleonebot.ui.BotConfigJson;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Instant;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

public final class EvidenceBundleTest {
    private static void check(boolean ok, String why) { if (!ok) throw new AssertionError(why); }
    private static File write(File dir, String name, String text) throws IOException {
        File f = new File(dir, name);
        Files.createDirectories(f.getParentFile().toPath());
        Files.write(f.toPath(), text.getBytes(StandardCharsets.UTF_8));
        return f;
    }
    private static void privacy(String s) {
        for (String marker : new String[]{"FAKE", "9976654433", "私人内容", "猜测", "机器人甲", "842226772", "slotA", "UNSAFE", "malicious"}) {
            check(!s.contains(marker), "unredacted synthetic marker: " + marker);
        }
    }
    private static Map<String, String> unzip(File f) throws IOException {
        check(f != null && f.isFile() && f.getName().endsWith(".zip"), "archive creation");
        Map<String, String> map = new HashMap<>();
        try (ZipInputStream zip = new ZipInputStream(new FileInputStream(f))) {
            ZipEntry e;
            while ((e = zip.getNextEntry()) != null) {
                String name = e.getName();
                privacy(name);
                check(!name.contains("..") && !name.startsWith("/"), "entry name");
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] bytes = new byte[8192];
                int n;
                while ((n = zip.read(bytes)) != -1) buf.write(bytes, 0, n);
                String body = buf.toString("UTF-8");
                privacy(body);
                check(map.put(name, body) == null, "entry duplicate");
                if (name.endsWith(".json")) BotConfigJson.parse(body);
                if (name.endsWith(".jsonl") && !body.isEmpty()) for (String line : body.split("\n")) BotConfigJson.parse(line);
            }
        }
        return map;
    }
    private static String event(long ts, String code, String fields) {
        return "{\"tsWall\":" + ts + ",\"code\":\"" + code + "\"" + fields + "}\n";
    }
    private static final String[] STAGES = ("earlierGroupRecordOnly earlierDirect historyStart historySkip historyError "
            + "faceSyncRead faceCapacityRead faceReadError faceReadSkip").split(" ");
    private static final String[] GAUGES = ("ingressPending ingressOldestMs ingressPeak ingressRunning ingressPeakWaitMs "
            + "deferredTasks pendingAgeMs heldAgeMs leasedAgeMs deferredAgeMs").split(" ");

    private static String flowSamples(long t, String same) {
        String qq = same + ",\"platform\":\"qq\",\"domain\":\"flow\"";
        Map<String, Integer> counts = new HashMap<>();
        for (String field : STAGES) counts.put(field, counts.size());
        for (String field : GAUGES) counts.put(field, counts.size());
        StringBuilder data = new StringBuilder();
        for (String code : new String[]{"FLOW_MINUTE", "FLOW_15M"}) {
            data.append(event(t, code, qq + ",\"snapshot\":" + EvidenceRedactor.json(counts)));
        }
        for (String name : STAGES) data.append(event(t, "FLOW_STAGE", qq + ",\"snapshot\":{\"stage\":\"" + name + "\"}"));
        return data + event(t, "FLOW_WINDOW", qq + ",\"snapshot\":{\"trigger\":\"segment\",\"startMs\":1,\"endMs\":2}")
                + event(t, "FLOW_STAGE", qq + ",\"snapshot\":{\"stage\":\"FAKE-stage\",\"messageId\":9976654433}")
                + event(t, "FLOW_STAGE", qq + ",\"snapshot\":{\"stage\":\"ingressRunning\"}")
                + event(t, "FLOW_WINDOW", qq + ",\"snapshot\":{\"trigger\":\"FAKE-trigger\"}")
                + event(t, "FLOW_MINUTE", qq + ",\"historyStart\":22,\"meta\":{\"snapshot\":{\"ingressPeak\":55}},"
                    + "\"snapshot\":{\"historyStart\":\"FAKE\",\"ingressPeak\":\"10\",\"heldAgeMs\":true,\"faceReadError\":{\"v\":6}}")
                + event(t, "OTHER", qq + ",\"snapshot\":{\"earlierDirect\":1}")
                + event(t, "FLOW_15M", ",\"platform\":\"bilibili\",\"loginSegmentId\":\"\",\"snapshot\":{\"effective\":0}")
                + event(t, "FLOW_15M", ",\"platform\":\"qq\",\"loginSegmentId\":\"FAKE-old\",\"snapshot\":{\"effective\":99}");
    }

    private static void checkFlow(Map<String,String> zip) {
        String[] lines = zip.get("health/flow-20261219.jsonl").split("\n");
        Object id = BotConfigJson.get(BotConfigJson.parse(zip.get("index.json")), "loginSegmentId");
        check(id.toString().startsWith("anon-") && id.equals(BotConfigJson.get(BotConfigJson.parse(
                zip.get("health/events-20261218.jsonl").split("\n")[0]), "loginSegmentId")), "segment alias: index / native");
        int i = 0;
        for (String code : new String[]{"FLOW_MINUTE", "FLOW_15M"}) {
            Object row = BotConfigJson.parse(lines[i++]);
            check(code.equals(BotConfigJson.get(row, "code")) && "qq".equals(BotConfigJson.get(row, "platform"))
                    && id.equals(BotConfigJson.get(row, "loginSegmentId")) && "matched".equals(BotConfigJson.get(row, "_segmentScope")), "flow segment");
            int value = 0;
            for (String[] fields : new String[][]{STAGES, GAUGES}) for (String field : fields) {
                Object got = BotConfigJson.get(row, "snapshot." + field);
                check(!(got instanceof String) && Integer.toString(value++).equals(got.toString()), code + ": " + field);
            }
        }
        for (String name : STAGES) check(name.equals(BotConfigJson.get(BotConfigJson.parse(lines[i++]), "snapshot.stage")), name);
        check(lines[i++].contains("\"trigger\":\"segment\""), "segment split");
        check(lines[i++].contains("\"messageId\":\"anon-"), "stage message ID still redacted");
        check(!lines[i++].contains("\"stage\""), "gauge as stage");
        check(!lines[i++].contains("\"trigger\""), "unknown trigger");
        for (int k = 0; k < 2; k++) {
            String text = lines[i++];
            for (String[] fields : new String[][]{STAGES, GAUGES}) for (String field : fields)
                check(!text.contains(field), "not a numeric flow snapshot: " + field);
        }
        check(lines[i].contains("bilibili") && lines[i].contains("time_only") && lines[i].contains("\"loginSegmentId\":\"\"")
                && lines.length == i + 1, "other platform has no segment, mismatched segment removed");
        check(!zip.get("health/agent-events-20261218.jsonl").contains("historyStart"), "no flow permission on other tracks");
    }
    public static void main(String[] args) throws Exception {
        File files = new File(args[0]);
        File root = new File(files, "rootfs/opt/whale");
        File state = new File(root, "qq-state");
        File health = new File(state, "health");
        long t = Instant.parse("2026-12-18T16:00:00Z").toEpochMilli();
        long from = t - 300000L, to = t + 300000L;
        String same = ",\"loginSegmentId\":\"FAKE-login\",\"bootId\":\"FAKE-generation\"";
        String notice = "下线通知：你的账号当前登录已失效，请重新登录。";
        String events = event(from - 1, "PROBE_OK", same)
                + event(from, "LOGIN_OK", same + ",\"uin\":9976654433,\"source\":\"native.login\",\"evidence\":\"observed\",\"title\":\"猜测\"")
                + event(t, "KICKED_OFFLINE", same + ",\"incidentId\":\"FAKE-report\",\"source\":\"native.lifecycle\",\"sourceCode\":null,\"detail\":\"" + notice + "\",\"snapshot\":{\"notice\":{\"kickType\":2,\"appId\":521,\"sameDevice\":false},\"groupId\":842226772,\"token\":\"FAKE\"}")
                + event(to, "ONEBOT_READY", ",\"loginSegmentId\":\"FAKE-other\"")
                + event(to + 1, "BOOT", "")
                + event(t, "AGENT_TOOL_FAIL", ",\"detail\":\"HTTP 403 Bearer FAKE\"")
                + "{\"tsWall\": 42,\n" + "{\"detail\":\"FAKE\"}\n"
                + event(t, "OUTBOUND_RESULT", same + ",\"snapshot\":{\"messageId\":9976654433,\"stage\":\"returnedWithoutId\",\"action\":\"send_group_msg\",\"bridgeCalled\":true},\"detail\":\"retcode=1200\"");
        File original = write(health, "events-20261218.jsonl", events);
        write(health, "events-20261219.jsonl", event(to, "MSF_STATUS_CHANGE", same) + event(t, "LOGIN_SAMPLE", same
                + ",\"kind\":\"sample\",\"source\":\"local.lifecycle\",\"snapshot\":{\"authenticated\":true,\"intervalMs\":60004},\"detail\":\"本地会话采样，非平台在线证明\""));
        write(health, "android-events-20261217.jsonl", event(t, "USER_STOP_QQ", ",\"snapshot\":{\"chat\":\"私人内容\",\"status\":\"FAKE\"}"));
        write(health, "agent-events-20261218.jsonl", event(t, "AGENT_LLM_FAIL", ",\"detail\":\"HTTP 429\",\"evidenceRef\":\"/FAKE/path\",\"meta\":{\"apiKey\":\"FAKE\",\"prompt\":\"私人内容\"}")
                + event(t, "FLOW_15M", ",\"snapshot\":{\"historyStart\":9}"));
        write(health, "monitor-20261218.jsonl", event(t, "NOT_KICKED", same + ",\"sourceCode\":0,\"detail\":\"duration_ms=1403\",\"explain\":\"猜测\""));
        write(health, "forensics-20261218.jsonl", event(t, "PRE_OFFLINE_FORENSICS", ",\"last5mTimeline\":[{\"at\":" + (from-1) + ",\"retcode\":499},{\"at\":"+ t +",\"retcode\":429,\"action\":\"send_group_msg\"}]"));
        write(health, "annotations.jsonl", "{\"at\":" + t + ",\"by\":\"机器人甲\",\"label\":\"manual_op\",\"incidentKey\":\"FAKE-report\",\"note\":\"私人内容\"}\n"
                + "{\"at\":" + t + ",\"label\":\"delivery_observed\"}\n{\"at\":" + t + ",\"label\":\"delivery_not_seen\"}\n");
        write(health, "flow-20261218.jsonl", event(t, "FLOW_15M", ",\"snapshot\":{\"messageId\":19,\"trigger\":6,\"effective\":7,\"partial\":true,\"p95\":11}")
                + event(t, "FLOW_STAGE", ",\"snapshot\":{\"stage\":\"messageId\",\"ref\":12,\"run\":14,\"op\":22,\"ageMs\":null}"));
        write(health, "flow-20261219.jsonl", flowSamples(t, same));
        write(health, "traffic-20261218.jsonl", event(t, "TRAFFIC_MINUTE", ",\"resource\":{\"unconfirmedLines\":12,\"fdSoftLimit\":1024},\"operationResults\":{\"returnedWithId\":18},\"nativeRejects\":{\"malicious\":1,\"send_group_msg:r120\":6}")
                + event(t, "TRAFFIC_MINUTE", ""));
        write(health, "other-FAKE.jsonl", event(t, "FAKE", ",\"source\":\"UNSAFE\""));
        write(state, "monitor-events.jsonl", "{\"at\":" + t + ",\"code\":\"1006501\",\"title\":\"猜测\"}\n");
        write(state, "forensics-latest.json", "{\n  \"capturedAt\":" + t + ",\n  \"fdCount\":123\n}");
        write(state, "bot.log.1", "[2026-12-18T15:59:59.000Z] LOGIN_OK source=qr-or-quick uin=9976654433 uid=FAKE…\n");
        write(state, "bot.log", "[2026-12-18T16:00:00.000Z] NATIVE_KICKED_OFFLINE event received title=\"下线通知\" desc=\"你的账号当前登录已失效，请重新登录。\" sameDevice=false appId=123 kickType=1\n"
                + "[2026-12-18T16:00:01.000Z] ONEBOT_READY http=5500 ws=5510 Cookie=FAKE\n[2026-12-18T16:00:02Z] [聊天] 私人内容\n");
        write(state, "agent-standalone.log", "[onebot] connect ECONNREFUSED 127.0.0.1:5300\n[2026-12-18T16:00:00Z] connect ECONNREFUSED 127.0.0.1:5300\n");
        write(files, "rootfs/input/agent-app/package.json", "{\"version\":\"1.2.3\",\"name\":\"FAKE\"}");
        write(files, "logs/container.log", "[2026-12-18T16:00:00Z] READY FAKE\n");
        Map<String, String> z = unzip(EvidenceBundle.export(null, files, from, to, "", "FAKE-login"));
        String ev = z.get("health/events-20261218.jsonl"), index = z.get("index.json"), gaps = z.get("gaps.jsonl");
        check(ev.split("\n").length == 3 && ev.contains(notice) && ev.contains("native.lifecycle") && ev.contains("returnedWithoutId"), "selected events");
        check(ev.contains("\"sourceCode\":null") && !ev.contains("1006501") && ev.contains("\"sameDevice\":false"), "no synthetic code");
        check(z.get("health/events-20261219.jsonl").contains("MSF_STATUS_CHANGE"), "inclusive upper bound");
        check(z.get("health/events-20261219.jsonl").contains("LOGIN_SAMPLE") && z.get("health/events-20261219.jsonl").contains("\"authenticated\":true,\"intervalMs\":60004"), "login sample");
        check(z.get("health/android-events-20261217.jsonl").contains("time_only"), "misdated and unassigned");
        check(z.get("health/agent-events-20261218.jsonl").contains("HTTP 429"), "agent diagnostics");
        check(z.get("health/monitor-20261218.jsonl").contains("duration_ms=1403"), "monitor");
        for (String label : new String[]{"manual_op", "delivery_observed", "delivery_not_seen"}) check(z.get("health/annotations.jsonl").contains(label), "annotation separate");
        check(z.get("health/forensics-20261218.jsonl").contains("429") && !z.get("health/forensics-20261218.jsonl").contains("499"), "nested bounds");
        check(z.get("cache/forensics-latest.jsonl").contains("123") && z.get("cache/monitor-events.jsonl").contains("1006501"), "legacy caches");
        String traffic = z.get("health/traffic-20261218.jsonl"), flow = z.get("health/flow-20261218.jsonl");
        check(traffic.contains("unconfirmedLines") && traffic.contains("returnedWithId") && traffic.contains("send_group_msg:r120"), "traffic");
        check(flow.contains("\"messageId\":19") && flow.contains("\"trigger\":6") && flow.contains("\"ref\":12"), "flow fields");
        checkFlow(z);
        check(z.get("logs/bot.log").split("\n").length == 1 && z.get("logs/agent-standalone.log").contains("ECONNREFUSED"), "safe log");
        check(gaps.contains("\"line\":6,\"through\":6,\"count\":1,\"reason\":\"mixed_risk\"") && gaps.contains("malformed_json") && gaps.contains("no_timestamp") && gaps.contains("missing_resource") && gaps.contains("missing_operations"), "line gaps");
        check(index.contains("\"different_segment\":1") && index.contains("\"out_of_range\":2") && index.contains("\"terminalRows\":1") && index.contains("1.2.3"), "coverage");
        String anon = BotConfigJson.get(BotConfigJson.parse(ev.split("\n")[0]), "uin").toString();
        check(anon.startsWith("anon-") && z.get("logs/bot.log.1").contains(anon), "same alias across sources");
        Map<String, String> all = unzip(EvidenceBundle.export(null, files, from, to, null));
        check(!all.get("logs/bot.log.1").contains(anon) && all.get("health/events-20261218.jsonl").contains("ONEBOT_READY"), "fresh aliases per export");
        check(Arrays.equals(Files.readAllBytes(original.toPath()), events.getBytes(StandardCharsets.UTF_8)), "original unchanged");
        check(EvidenceBundle.export(null, files, to, from, "") == null && EvidenceBundle.export(null, files, from, to, "../qq-state") == null, "invalid input");
        File slot = new File(root, "qq-state-slots/slotA/health");
        write(slot, "events-20261218.jsonl", event(t, "LOGIN_OK", same) + event(t, "MANUAL_LOGIN_REQUIRED", same));
        Map<String, String> branch = unzip(EvidenceBundle.export(null, files, from, to, "slotA", "FAKE-login"));
        check(!branch.containsKey("logs/container.log") && !branch.containsKey("logs/bot.log") && branch.get("index.json").contains("\"endEvidence\":\"unknown\""), "slot isolation and open segment");
        write(slot, "events-20261219.jsonl", event(t, "TOKEN_EXPIRED", same + ",\"detail\":\"票据 FAKE\",\"sourceCode\":140022015")
                + event(t, "SSO_TICKET_STORM_OFFLINE", same + ",\"source\":\"local.ticket_rule\",\"detail\":\"连续票据错误 FAKE\",\"snapshot\":{\"inboundSilentMs\":202030,\"ticketPending\":true}")
                + event(t, "QUICK_LOGIN_FAILED", same + ",\"source\":\"native.quick_login\",\"sourceCode\":\"140022015\"")
                + event(t, "QUICK_LOGIN_STAGE", same + ",\"snapshot\":{\"quickStage\":\"submitted\",\"quickRecord\":\"eligible\"}")
                + event(t, "MSF_SSO_ERR", same + ",\"snapshot\":{\"argc\":2,\"firstType\":\"number\",\"secondType\":\"string\",\"secondContent\":\"literal\",\"msfDescription\":\"InvalidD2\",\"codeField\":\"argument\"}")
                + event(t, "MSF_STATUS_CHANGE", same + ",\"snapshot\":{\"changeReasonType\":0,\"secondType\":\"number\"}")
                + event(t, "MSF_SSO_ERR", same + ",\"snapshot\":{\"msfDescription\":\"InvalidD2 FAKE-private\",\"secondType\":\"FAKE-private\"}")
                + event(t, "MSF_STATUS_CHANGE", same + ",\"snapshot\":{\"changeReasonType\":123456789}")
                + event(t, "QUICK_LOGIN_OBSERVATION", same + ",\"source\":\"native.login_list\",\"snapshot\":{\"point\":\"T3\",\"bridgeClose\":\"returned\",\"quickFlag\":\"absent\",\"candidateCount\":1,\"count\":2,\"targetBound\":true,\"listResult\":\"0\",\"hit\":{\"uid\":\"FAKE-private\"}}")
                + event(t, "QUICK_LOGIN_OBSERVATION", ",\"snapshot\":{\"previousSegmentId\":\"FAKE-login\",\"point\":\"T5\",\"gap\":\"locality_unverified\",\"quickFlag\":\"FAKE-private\"}")
                + event(t, "QUICK_LOGIN_FAILED", ",\"snapshot\":{\"previousSegmentId\":\"FAKE-login\",\"previousIncidentId\":\"FAKE-private\",\"nativeElapsedMs\":181,\"unconfirmedSinceTraffic\":2}")
                + event(t, "QUICK_LOGIN_STAGE", same + ",\"snapshot\":{\"quickStage\":\"FAKE-private\",\"quickRecord\":\"FAKE-private\"}")
                + event(t, "MEDIA_READ_RESULT", same + ",\"source\":\"local.protocol\",\"snapshot\":{\"action\":\"get_message_videos\",\"stage\":\"transferFailed\",\"retcode\":1502,\"url\":\"FAKE-url\",\"path\":\"FAKE-path\"}")
                + event(t, "FORWARD_READ_RESULT", same + ",\"source\":\"local.protocol\",\"snapshot\":{\"action\":\"get_forward_msg\",\"stage\":\"forwardInnerRejected\",\"retcode\":1500,\"nativeResult\":5,\"resId\":\"FAKE-resource\"}")
                + event(t, "KICKED_OFFLINE", same + ",\"detail\":\"收到 QQ 下线通知，未提供提示正文\""));
        String[] ops = {"get_group_msg_history", "get_message_images", "get_message_videos", "fetch_custom_face_detail", "set_msg_emoji_like", "set_online_status", "send_poke", "set_group_reaction", "get_ptt_text", "get_record_text"};
        Map<String, Integer> actions = new HashMap<>();
        for (String op : ops) actions.put(op, 1);
        write(slot, "traffic-20261219.jsonl", event(t, "TRAFFIC_MINUTE", ",\"actionCounts\":" + EvidenceRedactor.json(actions)));
        Map<String, String> ends = unzip(EvidenceBundle.export(null, files, from, to, "slotA", "FAKE-login"));
        String ending = ends.get("health/events-20261219.jsonl");
        check(ending.contains("\"msfDescription\":\"InvalidD2\"") && ending.contains("\"changeReasonType\":0") && ending.contains("\"secondType\":\"string\"") && !ending.contains("123456789"), "strict MSF callback metadata");
        check(ending.contains("QUICK_LOGIN_OBSERVATION") && ending.contains("native.login_list") && ending.contains("\"quickFlag\":\"absent\"") && ending.contains("\"candidateCount\":1") && ending.contains("\"point\":\"T3\"") && ending.contains("locality_unverified") && !ending.contains("\"hit\""), "keep list facts and gaps, not rows");
        check(ending.contains("MEDIA_READ_RESULT") && ending.contains("transferFailed") && ending.contains("1502") && !ending.contains("FAKE-url") && !ending.contains("FAKE-path"), "media stages without locators");
        check(ending.contains("FORWARD_READ_RESULT") && ending.contains("forwardInnerRejected") && ending.contains("\"nativeResult\":5") && !ending.contains("FAKE-resource"), "forward read stages without private data");
        check(ending.contains("SSO_TICKET_STORM_OFFLINE") && ending.contains("202030") && ending.contains("ticketPending") && ending.contains("native.quick_login"), "preserve safe local stop and manual login facts");
        check(ending.contains("QUICK_LOGIN_STAGE") && ending.contains("submitted") && ending.contains("eligible") && !ending.contains("FAKE-private"), "only known quick stages survive export");
        check(ending.contains("\"previousSegmentId\":\"anon-") && ending.contains("\"nativeElapsedMs\":181") && ending.contains("\"unconfirmedSinceTraffic\":2") && !ending.contains("FAKE-login"), "previous segment is aliased, never a new login");
        check(ending.contains("TOKEN_EXPIRED") && ending.contains("140022015") && ending.contains("KICKED_OFFLINE") && !ending.contains("detail"), "keep terminal facts only");
        check(ends.get("index.json").contains("\"terminalRows\":2") && ends.get("gaps.jsonl").contains("terminal_text_filtered"), "terminal selection and field gaps");
        for (String op : ops) check(ends.get("health/traffic-20261219.jsonl").contains(op), "missing action " + op);
        boolean links = true;
        try { Files.createSymbolicLink(new File(root, "qq-state-slots/slotB").toPath(), state.toPath()); }
        catch (UnsupportedOperationException | IOException ignored) { links = false; }
        if (links) check(EvidenceBundle.export(null, files, from, to, "slotB") == null, "symlink escape");
        long now = System.currentTimeMillis() - 5000;
        StringBuilder data = new StringBuilder();
        for (int i = 0; i < 3000; i++) data.append(event(now, "TRAFFIC_MINUTE", ",\"inboundMessages\":" + i + ",\"resource\":{\"writeErrors\":0},\"operationResults\":{}"));
        char[] longRow = new char[300000]; Arrays.fill(longRow, 'x'); data.append(longRow).append('\n').append(event(now, "PROBE_OK", ""));
        write(health, "traffic-20260101.jsonl", data.toString());
        write(health, "events-20260101.jsonl", event(now, "PROBE_FAIL", ",\"detail\":\"私人内容\",\"meta\":{\"key\":\"FAKE\"}") + event(now, "LOGIN_OK", same));
        Map<String, String> big = unzip(EvidenceBundle.export(null, files, now - 1, now + 1, ""));
        check(big.get("health/traffic-20260101.jsonl").split("\n").length == 3001 && big.get("gaps.jsonl").contains("row_limit"), "no ZIP tail clipping");
        String brief = HealthBundle.exportText(null, files, 1);
        privacy(brief);
        check(brief.contains("\"brief_limit\":") && brief.contains("PROBE_FAIL") && brief.contains("row_limit"), "quick report explicit clipping");
        check(brief.contains("\"LOGIN_OK\":") && brief.length() < 180000, "quick report summary and frame");
        File txt = HealthBundle.export(null, files, 1);
        check(txt != null && txt.length() > 100, "quick report saved");
        privacy(new String(Files.readAllBytes(txt.toPath()), StandardCharsets.UTF_8));
        check(new File(files, "diagnostics").listFiles(f -> f.getName().endsWith(".part")).length == 0, "no partial output");
        System.out.println("ZIP entries=" + z.size() + "; large track rows=3001; link check=" + (links ? "passed" : "unavailable") + "; brief bytes=" + txt.length());
    }
}
