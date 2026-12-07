#!/usr/bin/env node
/**
 * [layer: tooling] 从 Android 真源 BotConfigSchema.java 与 Theme.java 精确导出跨端共享 JSON：
 *   - runtime-core/config-schema.json（全量配置元数据，单行分组确定性格式，供 Linux Web SPA / Electron 共享）
 *   - runtime-core/themes.json（6 套完整主题令牌，默认 dawn 晨纸）
 *
 * 通过直接编译运行 Java 真源提取，保证两端永远零漂移。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = path.join(ROOT, 'android', 'app', 'src', 'com', 'whaleonebot', 'ui');
const OUT_SCHEMA = path.join(ROOT, 'runtime-core', 'config-schema.json');
const OUT_THEMES = path.join(ROOT, 'runtime-core', 'themes.json');

const DRIVER_JAVA = `
package com.whaleonebot.ui;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;

public final class ExportSchemaDriver {
    static String esc(String s) {
        if (s == null) return "null";
        StringBuilder sb = new StringBuilder("\\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '\\\\') sb.append("\\\\\\\\");
            else if (c == '"') sb.append("\\\\\\"");
            else if (c == '\\n') sb.append("\\\\n");
            else if (c == '\\r') sb.append("\\\\r");
            else if (c == '\\t') sb.append("\\\\t");
            else if (c < 0x20) sb.append(String.format("\\\\u%04x", (int) c));
            else sb.append(c);
        }
        sb.append('"');
        return sb.toString();
    }

    static String argbCss(int c) {
        int a = (c >>> 24) & 0xFF;
        int r = (c >>> 16) & 0xFF;
        int g = (c >>> 8) & 0xFF;
        int b = c & 0xFF;
        if (a == 255) return String.format("#%02x%02x%02x", r, g, b);
        return String.format(java.util.Locale.US, "rgba(%d,%d,%d,%.3f)", r, g, b, a / 255.0);
    }

    static String typeName(int t) {
        switch (t) {
            case BotConfigSchema.BOOL: return "bool";
            case BotConfigSchema.INT: return "int";
            case BotConfigSchema.DEC: return "dec";
            case BotConfigSchema.TEXT: return "text";
            case BotConfigSchema.MULTI: return "multi";
            case BotConfigSchema.LIST: return "list";
            case BotConfigSchema.ENUM: return "enum";
            case BotConfigSchema.MAP: return "map";
            default: return "text";
        }
    }

    static String strArr(String[] arr) {
        if (arr == null) return "null";
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < arr.length; i++) {
            if (i > 0) sb.append(',');
            sb.append(esc(arr[i]));
        }
        sb.append(']');
        return sb.toString();
    }

    public static void main(String[] args) throws Exception {
        // 1. Export BotConfigSchema
        StringBuilder sb = new StringBuilder();
        int totalFields = 0;
        sb.append("{\\n  \\"schemaVersion\\": 1,\\n  \\"source\\": \\"android/app/src/com/whaleonebot/ui/BotConfigSchema.java\\",\\n");
        StringBuilder groupsJson = new StringBuilder("[");
        for (int gi = 0; gi < BotConfigSchema.GROUPS.length; gi++) {
            BotConfigSchema.Group g = BotConfigSchema.GROUPS[gi];
            if (gi > 0) groupsJson.append(',');
            groupsJson.append("\\n    {\\"id\\":").append(esc("group-" + gi))
                .append(",\\"title\\":").append(esc(g.title))
                .append(",\\"desc\\":").append(esc(g.desc))
                .append(",\\"sections\\":[");
            for (int si = 0; si < g.sections.length; si++) {
                BotConfigSchema.Section s = g.sections[si];
                if (si > 0) groupsJson.append(',');
                groupsJson.append("{\\"title\\":").append(esc(s.title))
                    .append(",\\"note\\":").append(esc(s.note))
                    .append(",\\"fields\\":[");
                for (int fi = 0; fi < s.fields.length; fi++) {
                    BotConfigSchema.Field f = s.fields[fi];
                    totalFields++;
                    if (fi > 0) groupsJson.append(',');
                    boolean isReadOnly = "store.contextTier".equals(f.path)
                        || "store.randomPercent".equals(f.path)
                        || "store.sliderMode".equals(f.path);
                    groupsJson.append("{\\"type\\":").append(esc(typeName(f.type)))
                        .append(",\\"path\\":").append(esc(f.path))
                        .append(",\\"tier\\":").append(esc(BotConfigSchema.isBasicField(f.path) ? "basic" : "advanced"))
                        .append(",\\"readOnly\\":").append(isReadOnly)
                        .append(",\\"label\\":").append(esc(f.label))
                        .append(",\\"hint\\":").append(esc(f.hint))
                        .append(",\\"placeholder\\":").append(esc(f.placeholder))
                        .append(",\\"factor\\":").append(f.factor)
                        .append(",\\"hasRange\\":").append(f.hasRange)
                        .append(",\\"min\\":").append(f.min)
                        .append(",\\"max\\":").append(f.max)
                        .append(",\\"maxChars\\":").append(f.maxChars)
                        .append(",\\"values\\":").append(strArr(f.values))
                        .append(",\\"valueLabels\\":").append(strArr(f.valueLabels))
                        .append(",\\"defBool\\":").append(f.defBool)
                        .append(",\\"mapKeyLabel\\":").append(esc(f.mapKeyLabel))
                        .append(",\\"mapValueLabel\\":").append(esc(f.mapValueLabel))
                        .append(",\\"mapValueNum\\":").append(f.mapValueNum)
                        .append('}');
                }
                groupsJson.append("]}");
            }
            groupsJson.append("]}");
        }
        groupsJson.append("\\n  ]");
        sb.append("  \\"groupCount\\": ").append(BotConfigSchema.GROUPS.length).append(",\\n");
        sb.append("  \\"totalItems\\": ").append(totalFields).append(",\\n");
        sb.append("  \\"groups\\": ").append(groupsJson).append("\\n}\\n");
        Files.write(Paths.get(args[0]), sb.toString().getBytes(StandardCharsets.UTF_8));

        // 2. Export Theme
        StringBuilder tb = new StringBuilder();
        tb.append("{\\n  \\"defaultTheme\\": ").append(esc(Theme.DEFAULT_ID)).append(",\\n  \\"themes\\": [");
        for (int i = 0; i < Theme.ALL.length; i++) {
            Theme th = Theme.ALL[i];
            if (i > 0) tb.append(',');
            tb.append("\\n    {\\"id\\":").append(esc(th.id))
                .append(",\\"name\\":").append(esc(th.name))
                .append(",\\"desc\\":").append(esc(th.desc))
                .append(",\\"dark\\":").append(th.dark)
                .append(",\\"colors\\":{")
                .append("\\"g0\\":").append(esc(argbCss(th.g0)))
                .append(",\\"g1\\":").append(esc(argbCss(th.g1)))
                .append(",\\"g2\\":").append(esc(argbCss(th.g2)))
                .append(",\\"textPrimary\\":").append(esc(argbCss(th.textPrimary)))
                .append(",\\"textSecondary\\":").append(esc(argbCss(th.textSecondary)))
                .append(",\\"textTertiary\\":").append(esc(argbCss(th.textTertiary)))
                .append(",\\"cardFill\\":").append(esc(argbCss(th.cardFill)))
                .append(",\\"cardStroke\\":").append(esc(argbCss(th.cardStroke)))
                .append(",\\"accent\\":").append(esc(argbCss(th.accent)))
                .append(",\\"onAccent\\":").append(esc(argbCss(th.onAccent)))
                .append(",\\"toneStrong\\":").append(esc(argbCss(th.toneStrong)))
                .append(",\\"ghostFill\\":").append(esc(argbCss(th.ghostFill)))
                .append(",\\"ghostStroke\\":").append(esc(argbCss(th.ghostStroke)))
                .append(",\\"ghostText\\":").append(esc(argbCss(th.ghostText)))
                .append(",\\"logFill\\":").append(esc(argbCss(th.logFill)))
                .append(",\\"logText\\":").append(esc(argbCss(th.logText)))
                .append(",\\"shadowColor\\":").append(esc(argbCss(th.shadowColor)))
                .append("}}");
        }
        tb.append("\\n  ]\\n}\\n");
        Files.write(Paths.get(args[1]), tb.toString().getBytes(StandardCharsets.UTF_8));
        System.out.println("EXPORTED groups=" + BotConfigSchema.GROUPS.length + " fields=" + totalFields + " themes=" + Theme.ALL.length);
    }
}
`;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-schema-export-'));
try {
  const pkgDir = path.join(tmpDir, 'com', 'whaleonebot', 'ui');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.copyFileSync(path.join(UI_DIR, 'BotConfigSchema.java'), path.join(pkgDir, 'BotConfigSchema.java'));
  fs.copyFileSync(path.join(UI_DIR, 'Theme.java'), path.join(pkgDir, 'Theme.java'));
  fs.writeFileSync(path.join(pkgDir, 'IconView.java'), `
package com.whaleonebot.ui;
final class IconView {
    static final int CHECK=1, CHAT=2, DOT=3, BOX=4, IMAGE=5, TUNE=6, MUSIC=7, PLAY=8, TV=9, CHEV_R=10,
            QR=11, WIZARD=13, GLOBE=14, SHIELD=15, PALETTE=16, CPU=17, POWER=18;
}
`, 'utf8');
  fs.writeFileSync(path.join(pkgDir, 'ExportSchemaDriver.java'), DRIVER_JAVA, 'utf8');

  execFileSync('javac', [
    '-encoding', 'UTF-8',
    '-d', tmpDir,
    path.join(pkgDir, 'IconView.java'),
    path.join(pkgDir, 'BotConfigSchema.java'),
    path.join(pkgDir, 'Theme.java'),
    path.join(pkgDir, 'ExportSchemaDriver.java')
  ], { stdio: 'inherit' });

  const out = execFileSync('java', [
    '-Dfile.encoding=UTF-8',
    '-cp', tmpDir,
    'com.whaleonebot.ui.ExportSchemaDriver',
    OUT_SCHEMA,
    OUT_THEMES
  ], { encoding: 'utf8' });
  console.log(out.trim());
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
