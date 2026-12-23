package com.whaleonebot.ui;

import android.app.Dialog;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** A QQ plugin's own console tool. No platform enrollment, credential import or WebView. */
final class PluginLoginDialog {
    private final PluginsScreen screen;
    private final PluginsScreen.Route route;
    private final Handler timer = new Handler(Looper.getMainLooper());
    private final Runnable poll = () -> call("poll");
    private final Runnable expire = () -> stopScan("二维码已过期。请重新扫码，或先检测登录状态。");
    private final FrameLayout code;
    private final TextView status, start, check, logout, change;
    private final Dialog sheet;
    private Dialog confirmation;
    private long deadline;
    private volatile int generation;
    private boolean busy;
    private boolean hasAccount;

    PluginLoginDialog(PluginsScreen screen, PluginsScreen.Route route, String details, Runnable toggle, String toggleLabel) {
        this.screen = screen;
        this.route = route;
        LinearLayout body = Ui.column(screen.activity);
        ScrollView scroll = new ScrollView(screen.activity);
        scroll.addView(body);
        body.addView(Ui.strong(screen.activity, route.label, Theme.T_BODY, screen.t.textPrimary));
        body.addView(Ui.text(screen.activity, "只管理 QQ 聊天里的 B 站插件。独立 B 站平台需另行登录，写操作仍需授权。",
                Theme.T_BODY, screen.t.textSecondary));
        status = Ui.strong(screen.activity, "", Theme.T_BODY, screen.t.textPrimary);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        body.addView(status, spacing());
        code = new FrameLayout(screen.activity);
        code.setVisibility(View.GONE);
        body.addView(code, DashKit.mt(Ui.llp(MATCH_PARENT, screen.dp(260)), screen.dp(Theme.S1)));
        start = action(body, "扫码登录", true);
        check = action(body, "检测登录", false);
        logout = action(body, "注销插件账号", false);
        body.addView(Ui.text(screen.activity, details, Theme.T_BODY, screen.t.textSecondary), spacing());
        change = toggle == null ? null : action(body, toggleLabel, false);
        sheet = PromptSheet.custom(screen.activity, screen.t, "QQ 插件 · B 站", scroll,
                null, null, null, null, "关闭", null, false, true, d -> clear(), null);
        if (sheet == null) return;
        if (change != null) change.setOnClickListener(v -> { if (active() && !busy && deadline == 0) { close(); toggle.run(); } });
        start.setOnClickListener(v -> {
            if (deadline != 0) stopScan("已停止查询。若刚刚在手机确认，请检测登录状态。");
            else if (hasAccount && active() && !busy) confirmation = PromptSheet.confirm(screen.activity, screen.t,
                    "重新扫码登录？", route.label + "\n手机确认后将替换此插件当前使用的 B 站账号。", "重新扫码", true, () -> call("start"));
            else call("start");
        });
        check.setOnClickListener(v -> call(deadline == 0 ? "status" : "poll"));
        logout.setOnClickListener(v -> {
            if (!active() || busy || deadline != 0) return;
            confirmation = PromptSheet.confirm(screen.activity, screen.t, "注销 QQ 插件账号？",
                    route.label + "\n仅清除此插件保存的登录信息，不影响独立 B 站平台或 QQ 登录。",
                    "仅注销插件", true, () -> call("logout"));
        });
        call("status");
    }

    private LinearLayout.LayoutParams spacing() {
        return DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), screen.dp(Theme.S2));
    }

    private TextView action(LinearLayout body, String text, boolean primary) {
        TextView button = Ui.button(screen.activity, screen.t, text, primary);
        body.addView(button, spacing());
        return button;
    }

    private boolean active() {
        return sheet != null && sheet.isShowing() && screen.current(route);
    }

    void close() {
        clear();
        if (sheet != null) sheet.dismiss();
    }

    private void clear() {
        generation++;
        timer.removeCallbacksAndMessages(null);
        deadline = 0;
        busy = false;
        code.removeAllViews();
        code.setVisibility(View.GONE);
        if (confirmation != null) confirmation.dismiss();
    }

    private void stopScan(String text) {
        clear();
        display(text);
    }

    private void display(String text) {
        boolean scanning = deadline != 0;
        status.setText(text);
        start.setText(scanning ? "取消扫码" : hasAccount ? "重新扫码登录" : "扫码登录");
        start.setEnabled(scanning || !busy);
        check.setText(scanning ? "查询扫码结果" : "检测登录");
        check.setEnabled(!busy);
        logout.setVisibility(scanning ? View.GONE : View.VISIBLE);
        logout.setEnabled(!busy);
        if (change != null) change.setEnabled(!busy && !scanning);
    }

    private void call(String action) {
        if (!active()) { close(); return; }
        if (busy) return;
        if (deadline != 0 && SystemClock.elapsedRealtime() >= deadline) { expire.run(); return; }
        timer.removeCallbacks(poll);
        busy = true;
        final int request = ++generation;
        final long sentAt = SystemClock.elapsedRealtime();
        if (!"poll".equals(action)) display("start".equals(action) ? "正在获取本次二维码…"
                : "logout".equals(action) ? "正在注销插件账号…" : "正在核验插件登录状态…");
        else check.setEnabled(false);
        new Thread(() -> {
            Object result;
            synchronized (route.loginLock) {
                result = generation == request ? route.request("/api/plugins/call", PluginLoginProtocol.body(action)) : null;
            }
            boolean[][] dots = "start".equals(action) ? PluginLoginProtocol.modules(result) : null;
            screen.activity.runOnUiThread(() -> {
                if (generation != request) return;
                if (!active()) { close(); return; }
                busy = false;
                if (deadline != 0 && SystemClock.elapsedRealtime() >= deadline) { expire.run(); return; }
                if (dots != null) {
                    deadline = sentAt + 8 * 60_000L;
                    code.addView(image(dots), new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
                    code.setVisibility(View.VISIBLE);
                    timer.postDelayed(expire, Math.max(0, deadline - SystemClock.elapsedRealtime()));
                    display("请用哔哩哔哩扫一扫并确认。请勿转发二维码，最多有效 8 分钟。");
                    timer.postDelayed(poll, 3000);
                } else if (PluginLoginProtocol.pending(action, result)) {
                    display("scanned".equals(BotConfigJson.get(result, "state")) ? "已扫码，请在手机确认。" : "等待扫码，请勿转发二维码。");
                    timer.postDelayed(poll, 3000);
                } else {
                    if (PluginLoginProtocol.ok(result)) {
                        if ("status".equals(action)) hasAccount = Boolean.TRUE.equals(BotConfigJson.get(result, "login"))
                                || Boolean.TRUE.equals(BotConfigJson.get(result, "configured.sessdata"));
                        if ("logout".equals(action)) hasAccount = false;
                        if ("poll".equals(action) && "unverified".equals(BotConfigJson.get(result, "state"))) hasAccount = true;
                    }
                    stopScan(PluginLoginProtocol.message(action, result));
                    if ("poll".equals(action) && PluginLoginProtocol.ok(result) && "done".equals(BotConfigJson.get(result, "state"))) call("status");
                }
            });
        }, "qq-plugin-login").start();
    }

    private View image(boolean[][] dots) {
        View view = new View(screen.activity) {
            final Paint ink = new Paint();
            @Override protected void onDraw(Canvas canvas) {
                canvas.drawColor(Color.WHITE);
                // Two extra modules on each side supplement the two supplied by the plugin.
                int step = Math.min(getWidth(), getHeight()) / (dots.length + 4);
                int x0 = (getWidth() - dots.length * step) / 2, y0 = (getHeight() - dots.length * step) / 2;
                ink.setColor(Color.BLACK);
                ink.setAntiAlias(false);
                for (int y = 0; y < dots.length; y++) for (int x = 0; x < dots.length; x++) {
                    if (dots[y][x]) canvas.drawRect(x0 + x * step, y0 + y * step, x0 + (x + 1) * step, y0 + (y + 1) * step, ink);
                }
            }
        };
        view.setSaveEnabled(false);
        view.setContentDescription("本次 QQ 插件的 B 站登录二维码");
        return view;
    }
}

/** Pure protocol helpers, also exercised on the desktop JVM. Never echo plugin notes or errors. */
final class PluginLoginProtocol {
    private static final String DATA = "data:image/svg+xml;base64,";
    private static final Pattern HEADER = Pattern.compile("<svg xmlns=\"http://www\\.w3\\.org/2000/svg\" width=\"([0-9]{2,4})\" height=\"\\1\" viewBox=\"0 0 \\1 \\1\" shape-rendering=\"crispEdges\"><rect width=\"\\1\" height=\"\\1\" fill=\"#fff\"/><g fill=\"#111\">");
    private static final Pattern DOT = Pattern.compile("<rect x=\"([0-9]{1,4})\" y=\"([0-9]{1,4})\" width=\"6\" height=\"6\"/>");

    static String body(String action) {
        if (!("start".equals(action) || "poll".equals(action) || "status".equals(action) || "logout".equals(action))) throw new IllegalArgumentException();
        return "{\"id\":\"bilibili\",\"tool\":\"login\",\"args\":{\"channel\":\"console\",\"action\":\"" + action + "\"}}";
    }

    static boolean ok(Object result) { return Boolean.TRUE.equals(BotConfigJson.get(result, "ok")); }

    private static Object binding(Object doc, String id, String platform, String account, String field) {
        List<Object> rows = BotConfigJson.asArray(BotConfigJson.get(doc, "bindings"));
        Object match = null;
        if (rows != null) for (Object row : rows) {
            if (!id.equals(BotConfigJson.get(row, "id"))) continue;
            if (match != null || !platform.equals(BotConfigJson.get(row, "platform"))
                    || !account.equals(BotConfigJson.get(row, field)) || !"verified".equals(BotConfigJson.get(row, "state"))) return null;
            match = row;
        }
        return match;
    }

    static int bindingPort(Object proof, Object live, String bot, String id, String platform, String account, long now) {
        if (!bot.equals(BotConfigJson.get(proof, "botId")) || !String.valueOf(BotConfigJson.get(proof, "runId")).matches("[a-f0-9]{32}")) return 0;
        double age = now - BotConfigJson.numOf(BotConfigJson.get(proof, "updatedAt"));
        if (!(age >= 0 && age < 30000) || binding(live, id, platform, account, "accountId") == null) return 0;
        Object row = binding(proof, id, platform, account, "selfId");
        double port = BotConfigJson.numOf(BotConfigJson.get(row, "consolePort"));
        return port >= 1024 && port <= 65535 && port != 3210 && (int)port == port ? (int)port : 0;
    }

    static boolean pending(String action, Object result) {
        Object state = BotConfigJson.get(result, "state");
        return "poll".equals(action) && ok(result) && ("waiting".equals(state) || "scanned".equals(state));
    }

    static String message(String action, Object result) {
        if (!ok(result)) {
            if ("poll".equals(action) && String.valueOf(BotConfigJson.get(result, "error")).contains("过期")) return "二维码已过期，请重新扫码。";
            if ("E_DOWN".equals(BotConfigJson.get(result, "code"))) return "插件启动失败，请检查版本和依赖。";
            return "未能确认操作结果。请检查当前运行端与插件状态后再检测登录。";
        }
        if ("logout".equals(action)) return "已注销 QQ 插件账号。独立 B 站平台不受影响。";
        if ("start".equals(action)) return "插件未返回可识别的二维码，请检查插件版本后重试。";
        if ("poll".equals(action)) {
            Object state = BotConfigJson.get(result, "state");
            if ("unverified".equals(state)) return "已保存，尚未核验通过。请稍后检测登录。";
            if ("expired".equals(state)) return "二维码已过期，请重新扫码。";
            if ("done".equals(state)) return "扫码已确认，正在复核…";
            return "扫码结果未知，请检测登录状态。";
        }
        if (!Boolean.TRUE.equals(BotConfigJson.get(result, "apiOk"))) return "暂时无法在线核验，请稍后重新检测。";
        Object login = BotConfigJson.get(result, "login");
        if (Boolean.FALSE.equals(login)) return Boolean.TRUE.equals(BotConfigJson.get(result, "configured.sessdata"))
                ? "已保存，但登录已失效。请重新扫码。" : "插件未登录。可使用不需要账号的功能。";
        String mid = String.valueOf(BotConfigJson.get(result, "mid"));
        if (!Boolean.TRUE.equals(login) || !mid.matches("[1-9][0-9]{0,19}")) return "未能核实插件账号，请重新检测。";
        if (Boolean.FALSE.equals(BotConfigJson.get(result, "owner.matches"))) return "UID " + mid + " 与插件绑定的主人不符，请核对账号。";
        return "插件已登录 · UID " + mid + (Boolean.TRUE.equals(BotConfigJson.get(result, "writable")) ? "" : "（只读）");
    }

    /** Accept only the exact, bounded rectangular grid emitted by qrDataUrl. No SVG/XML execution. */
    static boolean[][] modules(Object result) {
        Object raw = BotConfigJson.get(result, "qrcodeDataUrl");
        if (!ok(result) || !"console".equals(BotConfigJson.get(result, "channel")) || !(raw instanceof String)) return null;
        String data = (String) raw;
        if (!data.startsWith(DATA) || data.length() > 1024 * 1024) return null;
        String svg;
        try { svg = new String(Base64.getDecoder().decode(data.substring(DATA.length())), StandardCharsets.US_ASCII); }
        catch (IllegalArgumentException malformed) { return null; }
        Matcher header = HEADER.matcher(svg);
        if (!header.lookingAt()) return null;
        int size = Integer.parseInt(header.group(1));
        int n = size / 6;
        if (size % 6 != 0 || n < 25 || n > 181 || n % 4 != 1) return null;
        boolean[][] dots = new boolean[n][n];
        int end = header.end(), count = 0;
        Matcher rect = DOT.matcher(svg);
        while (rect.region(end, svg.length()).lookingAt()) {
            int x = Integer.parseInt(rect.group(1)), y = Integer.parseInt(rect.group(2));
            if (x % 6 != 0 || y % 6 != 0 || x < 12 || y < 12 || x >= size - 12 || y >= size - 12 || dots[y/6][x/6]) return null;
            dots[y/6][x/6] = true;
            end = rect.end();
            count++;
        }
        return count > 100 && "</g></svg>".equals(svg.substring(end)) ? dots : null;
    }
}
