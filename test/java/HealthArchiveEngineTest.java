import com.whaleonebot.ui.HealthArchiveEngine;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.List;

/**
 * 纯 Java 逻辑单测：全栈故障下线档案与错误码观测台引擎（HealthArchiveEngine · v1.2.26）。
 */
public final class HealthArchiveEngineTest {

    private static int checks = 0;

    private static void check(boolean cond, String msg) {
        checks++;
        if (!cond) throw new AssertionError("FAIL: " + msg);
    }

    public static void main(String[] args) throws Exception {
        long t0 = 1_796_110_000_000L; // 固定基准时刻
        HealthArchiveEngine.Meta ticket = HealthArchiveEngine.metaOf("TOKEN_EXPIRED", "-10003", "container");
        check(ticket.isOfflineEvent && HealthArchiveEngine.ATTR_UNKNOWN.equals(ticket.attribution),
                "票据失效是会话故障，平台原因仍未知");
        HealthArchiveEngine.Meta stop = HealthArchiveEngine.metaOf("QQ_PROCESS_STOPPED_AWAITING_USER", "rc=42", "android");
        check(!stop.isOfflineEvent && !stop.isErrorEvent && HealthArchiveEngine.ATTR_INTERNAL.equals(stop.attribution),
                "本地按设计停止不是第二次掉线或崩溃");

        // 1. 噪音过滤 + 连环 -10004/-10003 + 5m 伴随观测聚合 + 双口径在线台账 + 人工标注反哺
        List<String> events = Arrays.asList(
                // 老版高频噪音（必须跳过，不污染事故）
                "{\"tsWall\":" + (t0 + 1000) + ",\"seq\":1,\"code\":\"INBOUND_BATCH\",\"evidence\":\"observed\"}",
                "{\"tsWall\":" + (t0 + 2000) + ",\"seq\":2,\"code\":\"INBOUND_MESSAGE\",\"evidence\":\"observed\"}",
                "{\"tsWall\":" + (t0 + 3000) + ",\"seq\":3,\"code\":\"OUTBOUND_OK\",\"evidence\":\"observed\"}",
                "{\"tsWall\":" + (t0 + 4000) + ",\"seq\":4,\"code\":\"SELFCHECK_SAMPLE\",\"evidence\":\"observed\"}",
                // 上线
                "{\"tsWall\":" + (t0 + 10_000) + ",\"seq\":5,\"code\":\"ONLINE_SEGMENT_START\",\"evidence\":\"observed\"}",
                // 四象限结算
                "{\"tsWall\":" + (t0 + 600_000) + ",\"seq\":6,\"code\":\"SILENCE_NONE\",\"evidence\":\"observed\"}",
                // 测试观测：-10004 不改 phase + 紧跟 3 次 -10003 + 5 分钟伴随观测
                "{\"tsWall\":" + (t0 + 1_200_000) + ",\"seq\":7,\"code\":\"SSO_ANOMALY_OBSERVED\",\"domain\":\"qq_auth\",\"experimental\":true,\"evidence\":\"observed\",\"rule\":{\"id\":\"ssoAnomalyObserve\",\"actual\":\"-10004\"},\"snapshot\":{\"phase\":\"agent-running\",\"msfStatus\":\"1\"},\"detail\":\"[测试观测] -10004\"}",
                "{\"tsWall\":" + (t0 + 1_230_000) + ",\"seq\":8,\"code\":\"MSF_SSO_ERR\",\"domain\":\"qq_auth\",\"experimental\":true,\"evidence\":\"observed\",\"rule\":{\"id\":\"msfSsoErr\",\"actual\":\"-10003\"},\"detail\":\"-10003\"}",
                "{\"tsWall\":" + (t0 + 1_260_000) + ",\"seq\":9,\"code\":\"MSF_SSO_ERR\",\"domain\":\"qq_auth\",\"experimental\":true,\"evidence\":\"observed\",\"rule\":{\"id\":\"msfSsoErr\",\"actual\":\"-10003\"},\"detail\":\"-10003\"}",
                "{\"tsWall\":" + (t0 + 1_500_000) + ",\"seq\":10,\"code\":\"SSO_ANOMALY_FOLLOWUP\",\"domain\":\"qq_auth\",\"experimental\":true,\"evidence\":\"observed\",\"snapshot\":{\"errCode\":\"-10004\",\"delta10003\":2,\"deltaIn\":0,\"deltaOutOk\":0,\"suspectedSilentOffline\":true},\"detail\":\"[测试观测·5分钟伴随] -10003x2 入站+0\"}",
                // 跨平台 + AI 核心 + 出站发送失败 + 人工关闭
                "{\"tsWall\":" + (t0 + 1_800_000) + ",\"seq\":11,\"src\":\"agent\",\"domain\":\"agent\",\"code\":\"AGENT_LLM_FAIL\",\"evidence\":\"observed\",\"detail\":\"429 rate limit\"}",
                "{\"tsWall\":" + (t0 + 1_900_000) + ",\"seq\":12,\"src\":\"android\",\"code\":\"BILI_SESSION_EXPIRED\",\"evidence\":\"observed\",\"detail\":\"B站失效\"}",
                "{\"tsWall\":" + (t0 + 2_000_000) + ",\"seq\":13,\"code\":\"OUTBOUND_FAIL\",\"domain\":\"qq_chat\",\"evidence\":\"observed\",\"rule\":{\"id\":\"outboundSendFail\",\"actual\":\"1504\"},\"detail\":\"send_group_msg fail 1504\"}",
                "{\"tsWall\":" + (t0 + 2_400_000) + ",\"seq\":14,\"src\":\"android\",\"code\":\"USER_STOP_QQ\",\"evidence\":\"observed\",\"detail\":\"手动关闭\"}"
        );

        String obsKey = "SSO_ANOMALY_OBSERVED:-10004@" + ((t0 + 1_200_000) / 60_000L);
        List<String> anns = Arrays.asList(
                "{\"incidentKey\":\"" + obsKey + "\",\"code\":\"SSO_ANOMALY_OBSERVED\",\"label\":\"true_offline\",\"note\":\"手机QQ显示离线\",\"at\":" + (t0 + 1_600_000) + ",\"by\":\"remote\"}"
        );

        HealthArchiveEngine.Report r = HealthArchiveEngine.parseRecords(events, anns, 7, t0 + 3_000_000);
        check(r.summary.silenceNoneCount == 1, "四象限 SILENCE_NONE 计数应为 1");
        // 连环 -10004 + 2 条 -10003 + followup 合并为 1 起事故 + LLM + B站 + 出站失败 + 人工关闭 = 5 起
        check(r.incidents.size() == 5, "聚合事故数应为 5，实际 " + r.incidents.size());

        HealthArchiveEngine.Incident ssoInc = null;
        for (HealthArchiveEngine.Incident it : r.incidents) {
            if ("SSO_ANOMALY_OBSERVED".equals(it.code)) ssoInc = it;
        }
        check(ssoInc != null, "应找到 SSO_ANOMALY_OBSERVED 聚合事故");
        check(ssoInc.count == 3, "伴随的 2 条 -10003 应折叠进同起事故(count=3)，实际 " + ssoInc.count);
        check(ssoInc.experimental, "应保留测试观测标记");
        check(ssoInc.followupSummary.contains("5分钟伴随"), "5 分钟伴随汇总应挂载到事故卡");
        check(ssoInc.annotation != null && HealthArchiveEngine.LABEL_TRUE_OFFLINE.equals(ssoInc.annotation.label),
                "人工标注应正确挂载");
        check("手机QQ显示离线".equals(ssoInc.annotation.note), "人工标注备注应保留");

        // 双口径在线台账验证（Q14）
        check(r.segments.size() == 1, "在线台账应有 1 段，实际 " + r.segments.size());
        HealthArchiveEngine.OnlineSegment seg = r.segments.get(0);
        check(!seg.active, "USER_STOP_QQ 应闭合在线段");
        check(seg.mainDurationMs == 2_390_000L, "主在线时长应为 2390s，实际 " + seg.mainDurationMs);
        check(seg.hasSuspectedOffline, "期间人工确认真下线应标记双口径疑似/确认静默下线");
        check(seg.effectiveDurationMs == 1_190_000L, "有效在线时长应为 1190s，实际 " + seg.effectiveDurationMs);

        // 错误码观测榜反哺验证（Q7/Q16）
        HealthArchiveEngine.CodeStat ssoStat = null;
        for (HealthArchiveEngine.CodeStat cs : r.codeStats) {
            if ("SSO_ANOMALY_OBSERVED:-10004".equals(cs.codeKey)) ssoStat = cs;
        }
        check(ssoStat != null, "错误码观测榜应含 SSO_ANOMALY_OBSERVED:-10004");
        check(ssoStat.markedTrueOffline == 1 && ssoStat.followupSuspectedOffline == 1,
                "错误码观测榜应正确反哺人工标注与 5m 伴随统计");

        // 5 大域与三分类统计验证（Q8）
        check(r.summary.byDomain.get(HealthArchiveEngine.DOMAIN_AGENT) == 1, "AI 核心域应为 1");
        check(r.summary.byDomain.get(HealthArchiveEngine.DOMAIN_PLATFORM) == 1, "跨平台域应为 1");
        check(r.summary.byAttribution.get(HealthArchiveEngine.ATTR_MANUAL) == 1, "人工操作归属应为 1");

        // 远程 P2P JSON 序列化/反序列化往返验证（Q10）
        String json = HealthArchiveEngine.toCompactJson(r, 50, 20, 20);
        HealthArchiveEngine.Report rt = HealthArchiveEngine.fromCompactJson(json);
        check(rt.incidents.size() == r.incidents.size(), "JSON 往返事故数应一致");
        check(rt.segments.size() == r.segments.size(), "JSON 往返在线段数应一致");
        check(rt.codeStats.size() == r.codeStats.size(), "JSON 往返错误码榜数应一致");
        check(rt.summary.totalAnnotated == 1, "JSON 往返人工标注统计应一致");

        // 磁盘双轨加载 + 人工标注落盘 + 仅清高频流量轨不动高价值轨（Q13/Q16）
        File dir = Files.createTempDirectory("whale-health-archive-").toFile();
        try {
            writeUtf8(new File(dir, "events-20261201.jsonl"), events.get(0) + "\n" + events.get(6) + "\n");
            writeUtf8(new File(dir, "agent-events-20261201.jsonl"), events.get(10) + "\n");
            writeUtf8(new File(dir, "traffic-20261201.jsonl"), "{\"code\":\"TRAFFIC_MINUTE\"}\n");
            boolean okAnn = HealthArchiveEngine.appendAnnotation(dir, obsKey, "SSO_ANOMALY_OBSERVED",
                    HealthArchiveEngine.LABEL_FALSE_ALARM, "虚惊一场", "local", t0 + 2_000_000);
            check(okAnn, "appendAnnotation 应返回 true");

            HealthArchiveEngine.Report diskR = HealthArchiveEngine.loadFromDir(dir, 0, t0 + 3_000_000);
            check(diskR.summary.trafficFileCount == 1, "应识别 1 个高频流量轨文件");
            check(diskR.incidents.size() == 2, "磁盘加载应自动过滤噪音行并读出 2 起事故");

            int cleared = HealthArchiveEngine.clearTrafficFiles(dir);
            check(cleared == 1, "手动清理应删除 1 个 traffic 文件");
            check(new File(dir, "events-20261201.jsonl").exists(), "手动清理绝不删除高价值 events 文件");
            check(new File(dir, "agent-events-20261201.jsonl").exists(), "手动清理绝不删除高价值 agent-events 文件");
            check(new File(dir, "annotations.jsonl").exists(), "手动清理绝不删除人工标注文件");
        } finally {
            File[] fs = dir.listFiles();
            if (fs != null) for (File f : fs) f.delete();
            dir.delete();
        }

        // 4. v1.2.27 诊断包 [2d] 聊天与 AI 执行错误格式化验证
        String sampleGrouped = "{\"status\":{\"counts\":{\"open\":2132,\"critical\":71,\"acknowledged\":0,\"resolved\":0}},\"summary\":{\"totalGroups\":2,\"totalHits\":12,\"openHits\":12,\"criticalHits\":3,\"byPlatform\":{\"qq\":10,\"bilibili\":0,\"douyin\":0,\"agent\":2}},\"groups\":[{\"severity\":\"critical\",\"platform\":\"qq\",\"state\":\"open\",\"titleZh\":\"OneBot 发送网关超时 (HTTP 504 · 结果未知)\",\"semanticCode\":\"ONEBOT_HTTP_504\",\"source\":\"sender\",\"totalHits\":3,\"latestMessage\":\"OneBot send_group_msg HTTP 504\"}],\"chatControls\":[{\"chatKey\":\"group:200000003\",\"mode\":\"blocked\"}]}";
        String bundle2d = HealthArchiveEngine.formatChatIncidentsForBundle(sampleGrouped);
        check(bundle2d.contains("open=2132") && bundle2d.contains("ONEBOT_HTTP_504") && bundle2d.contains("group:200000003=blocked"),
                "诊断包 [2d] 格式化应包含汇总计数、语义码分组与受控群闸门");

        System.out.println("HealthArchiveEngineTest OK (" + checks + " checks passed)");
    }

    private static void writeUtf8(File f, String text) throws Exception {
        FileOutputStream fos = new FileOutputStream(f, false);
        try {
            fos.write(text.getBytes(StandardCharsets.UTF_8));
        } finally {
            fos.close();
        }
    }
}
