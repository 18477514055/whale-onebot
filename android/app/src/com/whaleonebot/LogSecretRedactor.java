package com.whaleonebot;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Android 壳层日志逐行凭据脱敏器（P1-4）。
 *
 * <p>独立实现：在所有容器日志写入磁盘（container.log）与 logcat（WhaleLog）前统一清洗，
 * 避免长日志截断或异常堆栈将 API Key、Bearer Token、密码或登录二维码链接明文落盘。
 */
public final class LogSecretRedactor {
    private static final Pattern ANSI_OSC = Pattern.compile("(?:\\u001B\\]|\\u009D)[^\\u0007\\u001B\\u009C]*(?:\\u0007|\\u001B\\\\|\\u009C)");
    private static final Pattern ANSI_CSI = Pattern.compile("(?:\\u001B\\[|\\u009B)[0-?]*[ -/]*[@-~]");
    private static final Pattern QQ_LOGIN_URL = Pattern.compile("https?://txz\\.qq\\.com/p\\?[^\\s\"'<>]+", Pattern.CASE_INSENSITIVE);
    private static final Pattern QR_BLOCK_LINE = Pattern.compile("^[ \\t\\u2580-\\u259F]{6,}\\r?$", Pattern.MULTILINE);
    private static final Pattern AUTH_HEADER = Pattern.compile("(?im)^(\\s*Authorization\\s*:\\s*)[^\\r\\n]+");
    private static final Pattern BEARER_TOKEN = Pattern.compile("(?i)(Bearer\\s+)[A-Za-z0-9._~+/=-]{6,}");
    private static final Pattern LABELED_SECRET = Pattern.compile(
            "(?i)([\"']?(?:password|passwd|token|access_token|refresh_token|api_key|apikey|secret|authorization|cookie|a2|d2)[\"']?\\s*[:=]\\s*)(?:\"[^\"]*\"|'[^']*'|[^\\s,;}\\]\\)]+)"
    );
    private static final Pattern SK_KEY = Pattern.compile("\\bsk-[A-Za-z0-9_-]{12,}\\b");

    private LogSecretRedactor() {}

    /** 剥离终端 ANSI/OSC 转义控制符。 */
    public static String stripAnsi(String text) {
        if (text == null || text.isEmpty()) return "";
        String cleaned = ANSI_OSC.matcher(text).replaceAll("");
        return ANSI_CSI.matcher(cleaned).replaceAll("");
    }

    /** 对单行或多行日志执行凭据脱敏。 */
    public static String redact(String raw) {
        if (raw == null) return "";
        if (raw.isEmpty()) return "";
        String s = stripAnsi(raw);
        s = QR_BLOCK_LINE.matcher(s).replaceAll("[登录二维码已隐藏]");
        s = QQ_LOGIN_URL.matcher(s).replaceAll("[登录二维码链接已隐藏]");
        s = AUTH_HEADER.matcher(s).replaceAll("$1[已隐藏]");
        s = BEARER_TOKEN.matcher(s).replaceAll("$1[已隐藏]");
        s = LABELED_SECRET.matcher(s).replaceAll("$1[已隐藏]");
        s = SK_KEY.matcher(s).replaceAll("[已隐藏]");
        return s;
    }
}
