package com.whaleonebot;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicLong;

/**
 * [layer: shell-android] Android 侧健康事件写盘（D290 / 契约 §2）。
 *
 * <p>为什么需要它：容器侧 writer 只能记「容器内看得见的事」。心跳假死（进程活着但事件循环卡住）、
 * 保活自检、阈值变更，这些只有 App 自己能判 —— 没有这个写盘器，这三类问题就永远没有记录。
 *
 * <p>为什么用不同的文件名（{@code android-events-YYYYMMDD.jsonl}）：
 * <ul>
 *   <li>避免与容器 writer 双写同一个文件（两边各自 append，行会交错）；</li>
 *   <li>不干扰 {@code ContainerService.pickEventsFile} 的 {@code events-*} 匹配。</li>
 * </ul>
 *
 * <p>证据三档与 JS 侧同规：{@code inferred} 没有 evidenceRef ⇒ 降级为 {@code unknown} 并留痕；
 * {@code unknown} 必须写明「不知道什么」。绝不在这里编造原因。
 */
public final class HealthEventWriter {

    private static final Object LOCK = new Object();
    private static final AtomicLong SEQ = new AtomicLong();
    /**
     * ★ 进程代次必须是**进程内固定**的：每次 write 重新生成会让「同一代事件」无法聚合
     * （真机实测过：相邻两条事件的 bootId 都不一样）。
     */
    private static final String BOOT_ID =
            "a-" + Long.toString(System.currentTimeMillis(), 36) + "-" + android.os.Process.myPid();

    private HealthEventWriter() { }

    /** 与容器侧同一个 health 目录（App 通过 files 目录可达 rootfs）。 */
    public static File healthDir(File files) {
        return new File(files, "rootfs/opt/whale/qq-state/health");
    }

    /** 进程代次：App 本次进程启动算一代（进程内固定，见 BOOT_ID）。 */
    public static String bootId() {
        return BOOT_ID;
    }

    /**
     * 写一条事件。任何异常都吞掉：观测永远不许影响机器人运行。
     *
     * @return 实际写入的文件；失败返回 null
     */
    public static File write(File files, String kind, String code,
                             JSONObject rule, JSONObject snapshot,
                             String evidence, String evidenceRef,
                             String reasonClass, String unknown, String detail) {
        if (files == null || code == null || code.isEmpty()) return null;
        try {
            JSONObject ev = new JSONObject();
            long now = System.currentTimeMillis();
            String ev3 = evidence;
            String ref3 = evidenceRef == null ? "" : evidenceRef;
            String unk3 = unknown == null ? "" : unknown;
            String det3 = detail == null ? "" : detail;

            // 与 events.mjs 的 validateEvidence 同规：不合格就降级并留痕，不静默通过。
            if (!"observed".equals(ev3) && !"inferred".equals(ev3) && !"unknown".equals(ev3)) {
                ev3 = "unknown";
                unk3 = join(unk3, "证据等级缺失或无效");
                det3 = join(det3, "EVIDENCE_VALIDATION");
            } else if ("inferred".equals(ev3) && ref3.trim().isEmpty()) {
                ev3 = "unknown";
                unk3 = join(unk3, "evidence=inferred 但缺 evidenceRef");
                det3 = join(det3, "EVIDENCE_VALIDATION");
            }
            if ("unknown".equals(ev3) && unk3.trim().isEmpty()) {
                unk3 = "未说明不知道什么（写入方漏填）";
                det3 = join(det3, "EVIDENCE_VALIDATION");
            }

            long seq = SEQ.incrementAndGet();
            ev.put("v", 1);
            ev.put("seq", seq);
            ev.put("id", bootId() + "-" + Long.toString(now, 36) + "-" + Long.toString(seq, 36));
            ev.put("tsWall", now);
            ev.put("tsMono", android.os.SystemClock.elapsedRealtime());
            ev.put("bootId", bootId());
            ev.put("src", "android");
            ev.put("kind", kind == null ? "" : kind);
            ev.put("code", code);
            ev.put("fp", fingerprint(code, rule == null ? "" : rule.optString("id", ""),
                    snapshot == null ? "" : snapshot.optString("phase", "")));
            if (rule != null) ev.put("rule", rule);
            if (snapshot != null) {
                ev.put("snapshot", snapshot);
                // 只复制明确关联，不能用 Android 自身的 bootId 代填容器代次。
                for (String key : new String[]{"incidentId", "loginSegmentId", "relatedBootId"}) {
                    Object value = snapshot.opt(key);
                    if (value instanceof Number || (value instanceof String && !((String) value).trim().isEmpty())) {
                        ev.put(key, value);
                    }
                }
            }
            ev.put("evidence", ev3);
            ev.put("evidenceRef", ref3);
            if (reasonClass != null && !reasonClass.isEmpty()) ev.put("reasonClass", reasonClass);
            ev.put("unknown", unk3);
            ev.put("detail", det3);

            // 事件轨保留完整原档；不能截断已序列化的 JSON。Android 序列化失败可能返回 null。
            String line = ev.toString();
            if (line == null) return null;

            File dir = healthDir(files);
            if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) return null;
            String day = new SimpleDateFormat("yyyyMMdd", Locale.US).format(new Date(now));
            File out = new File(dir, "android-events-" + day + ".jsonl");
            synchronized (LOCK) {
                try (FileOutputStream fos = new FileOutputStream(out, true)) {
                    fos.write((line + "\n").getBytes(StandardCharsets.UTF_8));
                    fos.flush();
                }
                try { out.setReadable(true, false); } catch (Throwable ignored) { }
            }
            return out;
        } catch (Throwable ignored) {
            return null;
        }
    }

    /** 与 events.mjs 同算法的指纹（FNV-1a 32bit），保证两边同类事件能归到一组。 */
    static String fingerprint(String code, String ruleId, String phase) {
        String raw = nz(code) + "|" + nz(ruleId) + "|" + nz(phase);
        int h = 0x811c9dc5;
        for (int i = 0; i < raw.length(); i++) {
            h ^= raw.charAt(i);
            h *= 0x01000193;
        }
        String hex = Integer.toHexString(h);
        while (hex.length() < 8) hex = "0" + hex;
        return hex;
    }

    private static String join(String a, String b) {
        if (a == null || a.isEmpty()) return b;
        if (b == null || b.isEmpty()) return a;
        return a + "；" + b;
    }

    private static String nz(String s) { return s == null ? "" : s; }
}
