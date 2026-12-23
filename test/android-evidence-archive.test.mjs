import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ui = fileURLToPath(new URL('../android/app/src/com/whaleonebot/ui/', import.meta.url));
const tests = fileURLToPath(new URL('./java/', import.meta.url));

test('Android archive: old and new evidence, annotations, segments and remote projections', t => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'ArchiveCases.java');
  const health = join(dir, 'health');
  mkdirSync(health);
  const now = Date.parse('2026-12-19T00:01:00Z');
  const archived = join(health, 'events-20261218.jsonl');
  const old = JSON.stringify({ at: now - 90000, title: 'OLD_CLAIM', code: '1006501', detail: 'duration_ms=1403' });
  const row = JSON.stringify({ id: 'shared', v: 2, at: now, tsWall: now, source: 'model', code: 'MODEL_CALL', evidence: 'observed' });
  const body = JSON.stringify({ tsWall: now - 80000, code: 'BOT_EXIT_ABNORMAL', snapshot: { code: 'PROBE_OK' } }) + '\n'
    + Array.from({ length: 8001 }, (_, i) => JSON.stringify({ tsWall: now - 70000 + i, code: 'LOGIN_SAMPLE' })).join('\n') + '\n{';
  writeFileSync(archived, body);
  writeFileSync(join(dir, 'monitor-events.jsonl'), `${old}\n${row}\n`);
  mkdirSync(join(dir, 'legacy'));
  writeFileSync(join(dir, 'legacy', 'monitor-events.jsonl'), old);
  writeFileSync(join(health, 'monitor-20261219.jsonl'), row);
  writeFileSync(fixture, String.raw`import com.whaleonebot.ui.*;
import com.whaleonebot.ui.HealthArchiveEngine.*;
import static com.whaleonebot.ui.HealthArchiveEngine.*;
import java.util.*;
import java.io.File;
import javax.tools.*;
import com.sun.source.util.JavacTask;
class ArchiveCases {
    static String ev(long at, String boot, String segment, String code, String extra) {
        String source = boot.startsWith("d") ? "android" : "container";
        return "{\"tsWall\":" + at + ",\"evidence\":\"observed\",\"src\":\"" + source
            + "\",\"bootId\":\"" + boot + "\",\"loginSegmentId\":\"" + segment + "\",\"code\":\"" + code + "\"" + extra + "}";
    }
    static String note(String key, String label) {
        return "{\"incidentKey\":\"" + key + "\",\"at\":1,\"label\":\"" + label + "\"}";
    }
    public static void main(String[] args) throws Exception {
        // Parse Android views without linking to the SDK or triggering the application build.
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        DiagnosticCollector<JavaFileObject> diagnostics = new DiagnosticCollector<>();
        try (StandardJavaFileManager fm = compiler.getStandardFileManager(diagnostics,null,java.nio.charset.StandardCharsets.UTF_8)) {
            JavacTask task = (JavacTask) compiler.getTask(null,fm,diagnostics,null,null,fm.getJavaFileObjects(args[2],args[3]));
            task.parse();
            assert diagnostics.getDiagnostics().isEmpty() : diagnostics.getDiagnostics();
        }
        Report disk = loadFromDir(new File(args[0]), 1, Long.parseLong(args[1]));
        Report oldOnly = loadFromDir(new File(new File(args[0]).getParentFile(),"legacy/health"), 1, Long.parseLong(args[1]));
        assert oldOnly.summary.partial && oldOnly.summary.totalEvents == 1 && oldOnly.incidents.get(0).code.equals("HISTORICAL_RECORD");
        assert disk.summary.totalEvents == 8004 && disk.summary.totalIncidents == 3 : disk.summary.totalEvents;
        assert disk.summary.partial && disk.summary.unreadableRecords == 1;
        Incident old = disk.incidents.get(2);
        assert old.src.equals("unknown") && old.evidence.equals("unknown") && old.sourceCode.isEmpty();
        assert old.rawEvents.get(0).detail.contains("OLD_CLAIM") && old.rawEvents.get(0).legacyCode.equals("1006501");
        assert !formatBundleSummary(disk).matches("(?s).*(OLD_CLAIM|1403|1006501|OOM).*");
        String iid = ",\"incidentId\":\"same\"";
        List<String> events = Arrays.asList(
            ev(1000,"b","s","LOGIN_OK", ""), ev(2100,"b","s","ONEBOT_READY", ""),
            ev(2500,"b","s","ONLINE_SEGMENT_START", ""), ev(3000,"b","s","ONLINE_SEGMENT_END", ""),
            ev(3500,"b","s","LOGIN_SAMPLE", ""), ev(3900,"b","other","TOKEN_EXPIRED", iid),
            "{\"v\":2,\"at\":4000,\"tsWall\":4000,\"sessionId\":\"s\",\"bootId\":\"b\",\"source\":\"native.lifecycle\",\"code\":\"KICKED_OFFLINE\",\"evidence\":\"observed\"" + iid + "}",
            ev(4500,"b","s","KICKED_OFFLINE", iid + ",\"source\":\"native.lifecycle\",\"observedAt\":3950"),
            ev(4900,"d","s","QQ_PROCESS_STOPPED_AWAITING_USER", iid + ",\"relatedBootId\":\"b\""),
            ev(5100,"b","s2","LOGIN_OK", ""), ev(5300,"b","s2","ONLINE_SEGMENT_END", ""),
            ev(6100,"b2","s2","TOKEN_EXPIRED", iid), ev(6200,"b","s2","LOGIN_OBSERVATION_END", ""),
            ev(6400,"b","s3","LOGIN_OK", ""), ev(129000,"b","s3","LOGIN_SAMPLE", ""));
        Report r = parseRecords(events, null, 0, 300000);
        assert r.segments.size() == 3 && r.incidents.size() == 3 : r.incidents.size();
        OnlineSegment s = r.segments.get(2);
        assert s.startAt == 1000 && s.endAt == 3950 && s.status.equals("closed") && s.mainDurationMs == 2950;
        assert s.sampleCount == 1 && s.sampleGaps == 0 && s.protocolReadyAt == 2100 && s.businessReadyAt == 2500 && s.businessEndAt == 3000;
        assert r.segments.get(1).status.equals("unknown") && r.segments.get(1).endAt == 6200;
        assert r.segments.get(0).status.equals("pending") && r.segments.get(0).lastObservedAt == 129000;
        assert r.segments.get(0).sampleGaps == 1 && r.summary.currentOnlineMs == 0 && r.summary.maxOnlineMs == 2950;
        Incident end = r.incidents.get(1);
        assert end.count == 3 && end.rawEvents.size() == 3 && end.src.equals("container") && end.source.equals("native.lifecycle");
        assert end.attribution.equals("unknown") && end.isOffline && end.sourceCode.isEmpty();
        List<String> notes = Arrays.asList(note(end.incidentKey,"true_offline"),note(end.incidentKey,"false_alarm"),note(end.incidentKey,"manual_op"),
            note(end.incidentKey,"delivery_observed"),note(end.incidentKey,"delivery_not_seen"));
        Report withNotes = parseRecords(events, notes, 0, 300000);
        assert withNotes.summary.totalOffline == r.summary.totalOffline && withNotes.summary.byAttribution.equals(r.summary.byAttribution);
        Report copy = fromCompactJson(toCompactJson(withNotes,20,20,20));
        Incident annotated = copy.incidents.get(1);
        assert annotated.annotations.size() == 5 && annotated.annotation.label.equals("delivery_not_seen");
        assert annotationLabelZh(annotated.annotations.get(3).label).equals("确认已收到") && annotationLabelZh(annotated.annotation.label).equals("未见送达");
        assert annotated.attribution.equals("unknown") && annotated.isOffline && annotated.rawEvents.get(1).observedAt == 3950;
        assert copy.segments.get(2).endAt == 3950 && copy.segments.get(2).loginSegmentId.equals("s");
        assert copy.segments.get(0).sampleGaps == 1 && copy.summary.totalEvents == events.size();
        List<String> errors = new ArrayList<>();
        for (int k=0;k<48;k++) errors.add(ev(10+k,"b","s","OUTBOUND_FAIL",iid+",\"sourceCode\":1504"));
        errors.add(ev(70,"x","s","OUTBOUND_FAIL",iid));
        errors.add(ev(80,"b","t","OUTBOUND_FAIL",iid));
        errors.add(ev(90,"d","s","OUTBOUND_FAIL",iid+",\"relatedBootId\":\"other\""));
        errors.add(ev(100,"b","s","OUTBOUND_FAIL",",\"detail\":\"-10004 result=1200\""));
        errors.add(ev(101,"b","s","OUTBOUND_FAIL",",\"rule\":{\"actual\":\"1429\"}"));
        Report many = parseRecords(errors, Arrays.asList(note("OUTBOUND_FAIL@0","true_offline")), 0, 300000);
        assert many.incidents.size() == 6 && many.incidents.get(5).rawEvents.size() == 48;
        assert many.summary.totalErrors == 53 && many.codeStats.get(0).totalHits == 48 && many.codeStats.get(0).incidentCount == 1;
        assert many.incidents.get(0).rawCodeKey.equals("OUTBOUND_FAIL") && many.incidents.get(1).rawCodeKey.equals("OUTBOUND_FAIL");
        assert many.unmatchedAnnotations.size() == 1 && many.summary.totalAnnotated == 0;
        assert !many.incidents.get(0).incidentKey.equals(many.incidents.get(1).incidentKey);
        assert fromCompactJson(toCompactJson(many,10,10,10)).summary.partial;
        String op = ",\"operationId\":\"o\"";
        String obs = ",\"snapshot\":{\"obsId\":\"a\",\"deltaIn\":2}";
        Report refs = parseRecords(Arrays.asList(ev(10,"b","s","OUTBOUND_RESULT",op),ev(20,"b","s","OUTBOUND_FAIL",op),
            ev(30,"b","s","SSO_ANOMALY_OBSERVED",obs),ev(40,"b","s","SSO_ANOMALY_FOLLOWUP",obs)),null,0,200);
        assert refs.incidents.size() == 2 && refs.incidents.get(0).followupSummary.contains("+2");
        assert refs.incidents.get(1).count == 2 && refs.summary.totalErrors == 2;
        Report literal = parseRecords(Arrays.asList(ev(10,"b","s","FIRST",",\"id\":\"event-1\""),
            ev(20,"b","s","NEXT",",\"evidenceRef\":\"event-1\""),ev(25,"b","s","OTHER",",\"evidenceRef\":\"event-10\""),
            ev(30,"new","s","OTHER",",\"evidenceRef\":\"event-1\"")),null,0,200);
        assert literal.incidents.size()==3 && literal.incidents.get(2).count == 2;
        Report pending = parseRecords(Arrays.asList(ev(1000,"b","s","LOGIN_OK",""),ev(61000,"b","s","LOGIN_SAMPLE","")),null,0,100000);
        assert pending.summary.currentOnlineMs == 60000 && pending.incidents.isEmpty();
        Report legacy = fromCompactJson("{\"generatedAt\":3000,\"summary\":{\"totalOffline\":99},\"incidents\":[{\"titleZh\":\"OLD_CLAIM\",\"attribution\":\"external\",\"rawEvents\":[{\"tsWall\":12,\"code\":\"MSF_SSO_ERR\"},{\"tsWall\":13,\"code\":\"MSF_SSO_ERR\"}]}]}");
        assert legacy.summary.partial && legacy.summary.totalOffline == 0 && legacy.incidents.size() == 2;
        assert legacy.incidents.get(0).evidence.equals("unknown") && legacy.incidents.get(0).attribution.equals("unknown");
        QqAuthState missing = QqAuthState.parseBotJson("{\"phase\":\"agent-running\",\"health\":{\"anomaly\":{\"outboundFailCount\":3}},\"offlineMessage\":\"OLD_CLAIM\"}");
        assert !missing.shortBadge(true).contains("1504") && !missing.monitorDetail(true).contains("OLD_CLAIM");
        QqAuthState noCode = QqAuthState.parseBotJson("{\"health\":{\"sso\":{\"ticketErrorCount\":5}}}");
        assert !noCode.shortBadge(true).contains("-10003") && !noCode.monitorDetail(true).contains("-10003");
        NetworkRiskLogic.Report net = NetworkRiskLogic.classify(true,true,false,"tun0",null,null,true,false);
        assert net.isWarn() && net.summary.contains("tun0") && !(net.summary+net.detail).matches("(?s).*(劫持|掉线|-10003|风控).*");
    }
}`);
  const existing = ['HealthArchiveEngineTest', 'QqAuthStateTest', 'LoginHealthAndRiskTest'];
  execFileSync('javac', ['-encoding', 'UTF-8', '-d', dir,
    ...['HealthArchiveEngine', 'QqAuthState', 'NetworkRiskLogic', 'BotConfigJson'].map(name => join(ui, `${name}.java`)),
    ...existing.map(name => join(tests, `${name}.java`)), fixture], { stdio: 'inherit' });
  for (const name of ['ArchiveCases', ...existing]) {
    execFileSync('java', ['-ea', '-cp', dir, name, health, String(now), join(ui, 'LoginHealthScreen.java'), join(ui, 'BoundStartScreen.java')], { stdio: 'inherit' });
  }
  assert.equal(readFileSync(archived, 'utf8'), body);
  assert.equal(readFileSync(join(dir, 'monitor-events.jsonl'), 'utf8'), `${old}\n${row}\n`);
});

test('startup and health views avoid inferred causes and missing-data green lights', () => {
  for (const name of ['BoundStartScreen', 'LoginHealthScreen']) {
    const text = readFileSync(join(ui, `${name}.java`), 'utf8');
    assert.doesNotMatch(text, /正在劫持流量|极易触发|极易导致|会话与工具正常|运行自检正常|绿灯正常|即可重新出码/);
  }
});
