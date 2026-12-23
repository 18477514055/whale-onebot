package com.whaleonebot.ui;

import android.app.Activity;
import android.content.Context;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Map;

/**
 * 看板系列页面共用的取数通道：把「运行端控制台在哪个端口」「怎么带鉴权头」「怎么解析」
 * 这三件事收敛到一处，各子页只写 {@code DashApi.json("api/chats")} 这一句。
 *
 * <p>读写均按当前机器人路由。远控时 GET 缓存只在同一设备、机器人和路径内复用。
 *
 * <p><b>鉴权口径</b>：控制台无令牌时 {@code authorize()} 只放行「远端是回环 + {@code Host: 127.0.0.1:<port>}」，
 * 所以每个请求都显式写 Host 头（与 {@code MainActivity.requestAgentConfigReload} 同口径）。
 *
 * <p><b>线程约定</b>：所有方法都<b>同步阻塞</b>，调用方必须在后台线程里调；本类不碰任何 View。
 */
final class DashApi {

    /** 默认端口（容器里 {@code server.port} 的既定值）。 */
    private static final int DEFAULT_PORT = 41907;

    private static final class RemoteDashCacheEntry {
        final String body;
        final long fetchedAt;
        RemoteDashCacheEntry(String body, long fetchedAt) {
            this.body = body;
            this.fetchedAt = fetchedAt;
        }
    }

    private static final java.util.concurrent.ConcurrentHashMap<String, RemoteDashCacheEntry> REMOTE_CACHE =
            new java.util.concurrent.ConcurrentHashMap<String, RemoteDashCacheEntry>();
    private static final java.util.Set<String> REMOTE_IN_FLIGHT =
            java.util.Collections.newSetFromMap(new java.util.concurrent.ConcurrentHashMap<String, Boolean>());

    static void clearRemoteCache() {
        REMOTE_CACHE.clear();
        REMOTE_IN_FLIGHT.clear();
    }

    private DashApi() {
    }

    private static volatile String activeBotId = "";

    static void setActiveBotId(String botId) {
        activeBotId = botId == null ? "" : botId.trim();
    }

    static String activeBotId() {
        return activeBotId;
    }

    /** 主进程、独立核心、旧版分机器人目录。非主配置不存在也不能借用主配置。 */
    static File botConfig(File files, BotRegistry.Bot bot, boolean primary) {
        if (primary) return new File(files, "rootfs/agent/data/config.json");
        String core = bot.coreInstanceId;
        if (core == null || core.isEmpty() || core.equals("legacy-" + bot.id)) {
            // 旧实例后来以独立本体启动时，launchExtra 也会写入 instance-data。
            if (com.whaleonebot.ContainerService.isExtraBotAgentRunning(bot.id)) {
                if (core == null || core.isEmpty()) core = bot.id;
            } else return new File(files, "rootfs/agent/data/bots/" + bot.id + "/config.json");
        }
        return new File(files, "rootfs/opt/whale/instance-data/" + core + "/config.json");
    }

    /** 远程时端口由宿主解析；只有本机主进程允许使用默认端口。 */
    static int port(Context c) {
        com.whaleonebot.remote.RemoteControlManager rm = com.whaleonebot.remote.RemoteControlManager.peek();
        if (rm != null && rm.isRemote()) return DEFAULT_PORT;
        return localPort(c);
    }

    static int localPort(Context c) {
        String id = activeBotId;
        BotRegistry.Bot primary, bot;
        synchronized (BotRegistry.class) {
            if (BotRegistry.isRemoteMode()) return 0;
            primary = BotRegistry.primary();
            bot = id.isEmpty() ? primary : BotRegistry.get(id);
            if (bot == null && !id.isEmpty()) return 0;
        }
        return botPort(c.getFilesDir(), bot, bot == primary);
    }

    static int botPort(File files, BotRegistry.Bot bot, boolean primary) {
        if (bot != null && (!bot.enabled || !BotRegistry.KIND_BUILTIN.equals(bot.runtimeKind))) return 0;
        File config = botConfig(files, bot, primary);
        int port = ModelsScreen.U.consolePortOf(readText(config));
        if (port > 0) return port >= 1024 ? port : 0;
        int live = bot == null ? 0 : liveBindingConsolePort(files, bot);
        return live == 0 && primary ? DEFAULT_PORT : Math.max(0, live);
    }

    /** Only the selected bot's own supervisor may supply an ephemeral port. */
    private static int liveBindingConsolePort(File files, BotRegistry.Bot bot) {
        String core = bot.coreInstanceId;
        boolean legacy = core == null || core.isEmpty() || core.equals("legacy-" + bot.id);
        long now = System.currentTimeMillis();
        int best = 0;
        for (BotRegistry.Binding slot : bot.bindings) {
            if (!slot.id.matches("[A-Za-z0-9_-]{1,64}")) continue;
            File status = new File(files, "rootfs/opt/whale/" + (legacy ? "bindings/" :
                    "instance-data/" + core + "/channels/" + slot.id + "/") + bot.id + "/binding-status.json");
            if (!status.isFile() || status.length() <= 0 || status.length() > 65536) continue;
            try {
                org.json.JSONObject doc = new org.json.JSONObject(new String(
                        java.nio.file.Files.readAllBytes(status.toPath()), java.nio.charset.StandardCharsets.UTF_8));
                long at = doc.optLong("updatedAt", 0L);
                org.json.JSONArray rows = doc.optJSONArray("bindings");
                if (!bot.id.equals(doc.optString("botId")) || at <= 0 || at > now || now - at > 30_000L || rows == null) continue;
                for (int i = 0; i < rows.length(); i++) {
                    org.json.JSONObject row = rows.optJSONObject(i);
                    if (row == null || !slot.id.equals(row.optString("id")) || !slot.platform.equals(row.optString("platform"))
                            || !slot.accountId.equals(row.optString("selfId"))) continue;
                    int port = row.optInt("consolePort", 0);
                    String state = row.optString("state", "");
                    // The worker's console is up from "starting"; a QQ worker without an account never reaches "verified".
                    boolean serving = "verified".equals(state) || "starting".equals(state) || "disconnected".equals(state);
                    if (port >= 1024 && port < 65536 && serving) {
                        if (best != 0 && port != best) return -1;
                        best = port;
                    }
                }
            } catch (Throwable ignored) {}
        }
        return best;
    }

    /**
     * GET 一个控制台接口并解析成 JSON 树。
     *
     * @return 解析好的对象树；连不上 / 非 200 / 不是 JSON 都返回 {@code null}
     */
    static Object json(Context c, String path) {
        return json(c, path, 8000);
    }

    static Object json(Context c, String path, int timeoutMs) {
        String body = text(c, path, timeoutMs);
        if (body == null) return null;
        try {
            Object v = BotConfigJson.parse(body);
            return BotConfigJson.asObject(v) == null ? null : v;
        } catch (Throwable th) {
            return null;
        }
    }

    /** GET 原始文本（JSON 原文）；失败返回 null。 */
    static String text(Context c, String path, int timeoutMs) {
        int port = port(c);
        return get(port, path, timeoutMs);
    }

    /** Both ends check the same decoded target before cache lookup or loopback I/O. */
    static String remoteTarget(String path, String botId) {
        if (path == null || path.isEmpty() || path.startsWith("//") || botId == null) throw new IllegalArgumentException();
        java.net.URI uri = java.net.URI.create(path.startsWith("/") ? path : "/" + path);
        String route = uri.getPath();
        if (uri.getRawAuthority() != null || uri.getRawFragment() != null || route == null || !route.startsWith("/")
                || route.contains("//") || route.matches("(?s).*[\\\\%?#\\p{Cntrl}].*")) throw new IllegalArgumentException();
        for (String segment : route.split("/")) {
            if (".".equals(segment) || "..".equals(segment)) throw new IllegalArgumentException();
        }
        String lower = route.toLowerCase(java.util.Locale.ROOT);
        if (lower.equals("/api/rooms") || lower.startsWith("/api/rooms/")
                || lower.equals("/api/mcp/select") || lower.startsWith("/api/mcp/select/")
                || lower.equals("/api/extension-library") || lower.startsWith("/api/extension-library/")
                || lower.equals("/api/desktop-chat") || lower.startsWith("/api/desktop-chat/")) throw new SecurityException();
        String query = uri.getRawQuery();
        boolean seen = false;
        if (query != null) for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (!"botId".equals(decodeQuery(eq < 0 ? pair : pair.substring(0, eq)))) continue;
            String id = eq < 0 ? "" : decodeQuery(pair.substring(eq + 1));
            if (seen || id.isEmpty() || (!botId.isEmpty() && !botId.equals(id))) throw new IllegalArgumentException();
            botId = id;
            seen = true;
        }
        if (!botId.isEmpty() && !botId.matches("[a-zA-Z0-9_-]{1,64}")) throw new IllegalArgumentException();
        return botId;
    }

    private static String decodeQuery(String raw) {
        try { return java.net.URLDecoder.decode(raw, "UTF-8"); }
        catch (java.io.UnsupportedEncodingException impossible) { throw new AssertionError(impossible); }
    }

    /** 指定端口的 GET（远程模式下自动经 P2P 加密隧道代理到远端回环控制台，带自适应 SWR 本地缓存实现 0ms 秒开）。 */
    static String get(int port, final String path, final int timeoutMs) {
        final com.whaleonebot.remote.RemoteControlManager rm = com.whaleonebot.remote.RemoteControlManager.peek();
        if (rm != null && rm.isRemote()) {
            final String peerId = rm.activePeerId();
            if (peerId == null) return null;
            final String botId;
            try { botId = remoteTarget(path, activeBotId); }
            catch (RuntimeException invalid) { return null; }
            final String cacheKey = peerId + "|" + botId + "|" + path;
            // An old caller without a pinned bot follows the host's current primary. Never cache that alias.
            if (botId.isEmpty()) return fetchRemoteDashRaw(rm, peerId, botId, path, timeoutMs);
            final RemoteDashCacheEntry hit = REMOTE_CACHE.get(cacheKey);
            final long now = System.currentTimeMillis();
            final long freshTtl = rm.isCurrentChannelFast() ? 3000L : 12_000L;
            if (hit != null && now - hit.fetchedAt < freshTtl) {
                return hit.body;
            }
            if (hit != null && now - hit.fetchedAt < 120_000L) {
                // 缓存略旧但仍可用：0ms 立即返回旧数据，同时后台静默单飞刷新
                if (REMOTE_IN_FLIGHT.add(cacheKey)) {
                    Thread t = new Thread(() -> {
                        try {
                            String body = fetchRemoteDashRaw(rm, peerId, botId, path, timeoutMs);
                            if (body != null) REMOTE_CACHE.replace(cacheKey, hit, new RemoteDashCacheEntry(body, System.currentTimeMillis()));
                            else REMOTE_CACHE.remove(cacheKey, hit);
                        } finally {
                            REMOTE_IN_FLIGHT.remove(cacheKey);
                        }
                    }, "dash-swr");
                    t.setDaemon(true);
                    t.start();
                }
                return hit.body;
            }
            String body = fetchRemoteDashRaw(rm, peerId, botId, path, timeoutMs);
            if (body != null) {
                putRemoteCache(cacheKey, body);
                return body;
            }
            return null;
        }
        return getLocal(port, path, timeoutMs);
    }

    private static void putRemoteCache(String key, String body) {
        if (REMOTE_CACHE.size() > 64) REMOTE_CACHE.clear();
        REMOTE_CACHE.put(key, new RemoteDashCacheEntry(body, System.currentTimeMillis()));
    }

    private static String fetchRemoteDashRaw(com.whaleonebot.remote.RemoteControlManager rm, String peerId, String botId, String path, int timeoutMs) {
        try {
            org.json.JSONObject req = new org.json.JSONObject()
                    .put("path", path)
                    .put("timeoutMs", timeoutMs);
            if (!botId.isEmpty()) req.put("botId", botId);
            if (!peerId.equals(rm.activePeerId())) return null;
            org.json.JSONObject res = rm.callActiveRpc("dash.get", req, Math.max(8000, timeoutMs + 3000));
            return peerId.equals(rm.activePeerId()) && res.optBoolean("ok", false) ? res.optString("body", null) : null;
        } catch (Throwable th) {
            return null;
        }
    }

    static String getLocal(int port, String path, int timeoutMs) {
        return getLocal(port, path, timeoutMs, "");
    }

    private static String getLocal(int port, String path, int timeoutMs, String token) {
        if (port <= 0) return null;
        HttpURLConnection c = null;
        try {
            URL url = new URL("http://127.0.0.1:" + port
                    + (path.startsWith("/") ? path : "/" + path));
            c = (HttpURLConnection) url.openConnection(java.net.Proxy.NO_PROXY);
            c.setRequestMethod("GET");
            c.setInstanceFollowRedirects(false);
            if (!token.isEmpty()) c.setRequestProperty("x-console-token", token);
            c.setConnectTimeout(timeoutMs);
            c.setReadTimeout(timeoutMs);
            c.setUseCaches(false);
            c.setRequestProperty("Accept", "application/json");
            try {
                c.setRequestProperty("Host", "127.0.0.1:" + port);
            } catch (Throwable ignored) {
                // Host 是受保护头：个别实现会拒绝，拒了就用默认值（本来就是它）
            }
            int code = c.getResponseCode();
            if (code != 200) {
                closeQuietly(c.getErrorStream());
                return null;
            }
            return readAll(c.getInputStream());
        } catch (Throwable th) {
            return null;
        } finally {
            if (c != null) {
                try {
                    c.disconnect();
                } catch (Throwable ignored) {
                    // 连接马上回收
                }
            }
        }
    }

    // ---------------------------------------------------------------- 写通道

    /** 一次写请求的结果：HTTP 码 + 响应正文（非 200 时正文来自 errorStream，用来显示原因）。 */
    static final class Resp {
        final int code;
        final String body;

        Resp(int code, String body) {
            this.code = code;
            this.body = body == null ? "" : body;
        }

        boolean ok() {
            return code >= 200 && code < 300;
        }

        /** 从 {@code {"error":"..."}} 里取原因，取不到就给一句短的。 */
        String reason() {
            if (ok()) return "";
            if (body.length() > 0) {
                try {
                    Object v = BotConfigJson.parse(body);
                    String e = ModelsScreen.U.s(BotConfigJson.get(v, "error")).trim();
                    if (e.length() > 0) return e;
                } catch (Throwable ignored) {
                    // 不是 JSON：退回原始正文
                }
                return body.length() > 120 ? body.substring(0, 120) : body;
            }
            return code <= 0 ? "连不上运行端" : ("HTTP " + code);
        }
    }

    /** 统一的 JSON 读写结果包装，便于原生配置/运营/市场页一行调用且透明支持本机与远控 P2P。 */
    static final class Result {
        final boolean ok;
        final Object data;
        final String error;
        /** HTTP code, or <=0 when the request never reached the runtime. */
        final int code;

        Result(boolean ok, Object data, String error) { this(ok, data, error, ok ? 200 : -1); }

        Result(boolean ok, Object data, String error, int code) {
            this.ok = ok;
            this.data = data;
            this.error = error;
            this.code = code;
        }

        /** True when the runtime itself could not be reached; the request was never answered. */
        boolean unreachable() { return !ok && code <= 0; }
    }

    static Result get(Activity a, String path, int timeoutMs) {
        Object parsed = json(a, path, timeoutMs);
        if (parsed == null) return new Result(false, null, "连不上运行端接口");
        return new Result(true, parsed, null);
    }

    static Result post(Activity a, String path, String jsonBody, int timeoutMs) {
        return result(post(port(a), path, jsonBody, timeoutMs));
    }

    private static boolean currentLocal(String id, BotRegistry.Bot bot, boolean main) {
        com.whaleonebot.remote.RemoteControlManager rm = com.whaleonebot.remote.RemoteControlManager.peek();
        return (rm == null || !rm.isRemote()) && !BotRegistry.isRemoteMode() && id.equals(activeBotId)
                && bot != null && bot.enabled && BotRegistry.get(id) == bot && (BotRegistry.primary() == bot) == main
                && BotRegistry.KIND_BUILTIN.equals(bot.runtimeKind)
                && (main ? com.whaleonebot.ContainerService.isAgentRunning() && !com.whaleonebot.ContainerService.isExtraBotAgentRunning(id)
                         : com.whaleonebot.ContainerService.isExtraBotAgentRunning(id));
    }

    // Check the selected data directory's generation before sending a console token or a library item.
    // No default port, binding fallback, chat grant, remote proxy or automatic replay on mismatch.
    static Result extensionLocal(Context ctx, String id, String path, String body, int timeoutMs) {
        Result changed = new Result(false, null, "本机机器人或运行实例已变化，请启动对应本体并刷新", 409);
        try {
            if (id == null || !id.matches("[A-Za-z0-9_-]{1,64}") || path == null ||
                    !path.matches("/api/(?:config|(?:mcp|skills)(?:/[a-z-]+)*(?:\\?[^#\\r\\n]*)?)")) return changed;
            BotRegistry.Bot bot = BotRegistry.get(id);
            boolean main = bot == BotRegistry.primary();
            if (!currentLocal(id,bot,main)) return changed;
            CoreInventory.Instance core = BotRegistry.coreForBot(id);
            if (core == null || !id.equals(core.ownerId) || !BotRegistry.KIND_BUILTIN.equals(core.kind)
                    || !core.id.equals(bot.coreInstanceId) || !core.id.matches("[A-Za-z0-9_-]{1,71}")) return changed;
            File base = ctx.getFilesDir().getCanonicalFile();
            File config = botConfig(base,bot,main);
            File lock = new File(config.getParentFile(), ".server.lock");
            if (!config.equals(config.getCanonicalFile()) || !lock.equals(lock.getCanonicalFile())
                    || !config.isFile() || config.length()>8*1024*1024 || !lock.isFile() || lock.length()>4096) return changed;
            String raw = readText(config);
            int port = ModelsScreen.U.consolePortOf(raw);
            if (port < 1024 || port > 65535) return changed;
            if (!main) {
                int primary = ModelsScreen.U.consolePortOf(readText(new File(base,"rootfs/agent/data/config.json")));
                if (port != 41930 + Math.abs(id.hashCode()%400) || port == (primary>0 ? primary : DEFAULT_PORT)) return changed;
            }
            for (BotRegistry.Bot other : BotRegistry.list()) if (other != bot && com.whaleonebot.ContainerService.isExtraBotAgentRunning(other.id)
                    && port == 41930 + Math.abs(other.id.hashCode()%400)) return changed;
            String stamp = readText(lock);
            org.json.JSONObject holder = new org.json.JSONObject(stamp);
            String run = holder.getString("runId");
            if (!run.matches("[a-f0-9-]{36}") || holder.getBoolean("managed") || !id.equals(holder.getString("botId"))
                    || !(main ? "" : core.id).equals(holder.getString("coreId"))) return changed;
            String health = getLocal(port,"/healthz",Math.min(timeoutMs,3000));
            if (health == null || !run.equals(new org.json.JSONObject(health).optString("consoleRunId"))
                    || !stamp.equals(readText(lock)) || !currentLocal(id,bot,main) || !core.id.equals(bot.coreInstanceId)) return changed;
            Object value = BotConfigJson.get(BotConfigJson.parse(raw),"server.token");
            String token = value == BotConfigJson.MISSING ? "" : (String)value;
            if (!token.matches("[ -~]{0,8192}")) return changed;
            Result response;
            if (body == null) {
                String data = getLocal(port,path,timeoutMs,token);
                response = data == null ? new Result(false,null,"读取本机控制台失败，请检查授权和版本") : result(new Resp(200,data));
            } else response = result(postLocal(port,path,body,timeoutMs,token));
            return currentLocal(id,bot,main) && stamp.equals(readText(lock)) ? response : changed;
        } catch (Exception invalid) { return changed; }
    }

    private static Result result(Resp r) {
        if (r == null) return new Result(false, null, "连不上运行端接口");
        Object parsed = null;
        try {
            if (r.body != null && r.body.trim().length() > 0) parsed = BotConfigJson.parse(r.body);
        } catch (Throwable ignored) {}
        if (!r.ok()) return new Result(false, parsed, r.reason(), r.code);
        return new Result(true, parsed, null, r.code);
    }

    static Result delete(Activity a, String path, String jsonBody, int timeoutMs) {
        return result(request(a, "DELETE", path, jsonBody, timeoutMs));
    }

    static String str(Map<String, Object> m, String key, String fallback) {
        if (m == null || key == null) return fallback;
        Object v = m.get(key);
        if (v == null || v == BotConfigJson.NULL) return fallback;
        if (v instanceof BotConfigJson.Num) return ((BotConfigJson.Num) v).raw;
        String s = String.valueOf(v).trim();
        return s.length() == 0 ? fallback : s;
    }

    /** 通用 JSON 请求；旧宿主的 dash.post 会忽略 method，因此非 POST 只走 console_http。 */
    static Resp request(Context c, String method, String path, String jsonBody, int timeoutMs) {
        String m = (method == null || method.trim().isEmpty()) ? "POST" : method.trim().toUpperCase(java.util.Locale.ROOT);
        int p = port(c);
        if ("POST".equals(m)) return post(p, path, jsonBody, timeoutMs);
        com.whaleonebot.remote.RemoteControlManager rm = com.whaleonebot.remote.RemoteControlManager.peek();
        if (rm != null && rm.isRemote()) return requestRemote(rm, m, path, jsonBody, timeoutMs);
        if (p <= 0) return new Resp(-1, "");
        HttpURLConnection conn = null;
        try {
            URL url = new URL("http://127.0.0.1:" + p + (path.startsWith("/") ? path : "/" + path));
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod(m);
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setUseCaches(false);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            try { conn.setRequestProperty("Host", "127.0.0.1:" + p); } catch (Throwable ignored) {}
            if (jsonBody != null && !"GET".equals(m)) {
                conn.setDoOutput(true);
                byte[] bytes = jsonBody.getBytes("UTF-8");
                java.io.OutputStream out = conn.getOutputStream();
                try { out.write(bytes); out.flush(); } finally { try { out.close(); } catch (Throwable ignored) {} }
            }
            int code = conn.getResponseCode();
            java.io.InputStream is = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String body = is == null ? "" : readAll(is);
            return new Resp(code, body);
        } catch (Throwable th) {
            return new Resp(-1, String.valueOf(th.getMessage()));
        } finally {
            if (conn != null) try { conn.disconnect(); } catch (Throwable ignored) {}
        }
    }

    static Resp post(int port, String path, String jsonBody, int timeoutMs) {
        com.whaleonebot.remote.RemoteControlManager rm = com.whaleonebot.remote.RemoteControlManager.peek();
        if (rm != null && rm.isRemote()) return requestRemote(rm, "POST", path, jsonBody, timeoutMs);
        return postLocal(port, path, jsonBody, timeoutMs);
    }

    private static Resp requestRemote(com.whaleonebot.remote.RemoteControlManager rm, String method,
                                      String path, String jsonBody, int timeoutMs) {
        final String botId;
        try { botId = remoteTarget(path, activeBotId); }
        catch (SecurityException denied) { return new Resp(403, "仅限本机访问"); }
        catch (IllegalArgumentException invalid) { return new Resp(400, "无效的机器人或路径"); }
        try {
            boolean post = "POST".equals(method);
            org.json.JSONObject req = new org.json.JSONObject().put("method", method).put("path", path)
                    .put("body", post && jsonBody == null ? "{}" : jsonBody).put("timeoutMs", timeoutMs);
            if (!botId.isEmpty()) req.put("botId", botId);
            org.json.JSONObject res = rm.callActiveRpc(post ? "dash.post" : "console_http", req, Math.max(8000, timeoutMs + 3000));
            if (!"GET".equals(method)) REMOTE_CACHE.clear();
            return new Resp(res.optInt(post ? "code" : "status", -1), res.optString("body", ""));
        } catch (Exception th) {
            return new Resp(-1, String.valueOf(th.getMessage()));
        }
    }

    static Resp postLocal(int port, String path, String jsonBody, int timeoutMs) {
        return postLocal(port, path, jsonBody, timeoutMs, "");
    }

    static Resp postLocal(int port, String path, String jsonBody, int timeoutMs, String consoleToken) {
        if (port <= 0) return new Resp(-1, "");
        HttpURLConnection c = null;
        try {
            URL url = new URL("http://127.0.0.1:" + port
                    + (path.startsWith("/") ? path : "/" + path));
            c = (HttpURLConnection) url.openConnection(java.net.Proxy.NO_PROXY);
            c.setRequestMethod("POST");
            c.setInstanceFollowRedirects(false);
            if (!consoleToken.isEmpty()) c.setRequestProperty("x-console-token", consoleToken);
            c.setConnectTimeout(timeoutMs);
            c.setReadTimeout(timeoutMs);
            c.setUseCaches(false);
            c.setDoOutput(true);
            c.setRequestProperty("Accept", "application/json");
            c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            try {
                c.setRequestProperty("Host", "127.0.0.1:" + port);
            } catch (Throwable ignored) {
                // 受保护头，个别实现会拒绝；拒了就用默认值（本来就是它）
            }
            byte[] data = (jsonBody == null ? "{}" : jsonBody).getBytes("UTF-8");
            java.io.OutputStream out = c.getOutputStream();
            try {
                out.write(data);
                out.flush();
            } finally {
                try {
                    out.close();
                } catch (Throwable ignored) {
                    // 已写完
                }
            }
            int code = c.getResponseCode();
            if (code == 200) return new Resp(code, readAll(c.getInputStream()));
            return new Resp(code, readAll(c.getErrorStream()));
        } catch (Throwable th) {
            return new Resp(-1, String.valueOf(th.getMessage()));
        } finally {
            if (c != null) {
                try {
                    c.disconnect();
                } catch (Throwable ignored) {
                    // 连接马上回收
                }
            }
        }
    }

    // ---------------------------------------------------------------- 小工具

    /** 把相对时间（毫秒时间戳）写成「3 分钟前」这类短文本。 */
    static String ago(long ms) {
        if (ms <= 0) return "—";
        long d = System.currentTimeMillis() - ms;
        if (d < 0) d = 0;
        long s = d / 1000;
        if (s < 60) return s + " 秒前";
        long m = s / 60;
        if (m < 60) return m + " 分钟前";
        long h = m / 60;
        if (h < 24) return h + " 小时前";
        return (h / 24) + " 天前";
    }

    /** 时间戳 → 本地「MM-dd HH:mm」。 */
    static String when(long ms) {
        if (ms <= 0) return "—";
        return new java.text.SimpleDateFormat("MM-dd HH:mm", java.util.Locale.US)
                .format(new java.util.Date(ms));
    }

    /** 数组字段长度（不是数组按 0 算）。 */
    static int size(Object arr) {
        java.util.List<Object> list = BotConfigJson.asArray(arr);
        return list == null ? 0 : list.size();
    }

    /**
     * 对象里某个字段的字符串值（缺省空串）。
     *
     * <p><b>顺手反转义</b>：控制台把昵称/群名当成 HTML 片段下发（网页端直接塞 innerHTML），
     * 于是手机端会看到 {@code &#128997;&#128999;} 这种数字实体 —— 这里统一解回真字符，
     * 免得每个页面各写一遍。
     */
    static String str(Object root, String path) {
        return unescape(ModelsScreen.U.s(BotConfigJson.get(root, path)).trim());
    }

    /** 解 HTML 数字/命名实体（`&#128997;` `&#x1F995;` `&amp;` `&lt;` `&gt;` `&quot;` `&#39;`）。 */
    static String unescape(String s) {
        if (s == null || s.indexOf('&') < 0) return s == null ? "" : s;
        String cur = s;
        // ★ 控制台有**双重转义**的昵称（`&amp;#128997;`）：解一次会剩下 `&#128997;` 文本，
        //   所以最多连解 3 轮，直到不再出现 `&#` / `&amp;` 为止。
        for (int round = 0; round < 3 && cur.indexOf('&') >= 0; round++) {
            String next = unescapeOnce(cur);
            if (next.equals(cur)) break;
            cur = next;
            if (cur.indexOf("&#") < 0 && cur.indexOf("&amp;") < 0) break;
        }
        return cur;
    }

    private static String unescapeOnce(String s) {
        StringBuilder out = new StringBuilder(s.length());
        int i = 0;
        while (i < s.length()) {
            char c = s.charAt(i);
            if (c != '&') {
                out.append(c);
                i++;
                continue;
            }
            int semi = s.indexOf(';', i + 1);
            if (semi < 0 || semi - i > 10) {
                out.append(c);
                i++;
                continue;
            }
            String body = s.substring(i + 1, semi);
            String rep = null;
            try {
                if (body.startsWith("#x") || body.startsWith("#X")) {
                    rep = new String(Character.toChars(Integer.parseInt(body.substring(2), 16)));
                } else if (body.startsWith("#")) {
                    rep = new String(Character.toChars(Integer.parseInt(body.substring(1), 10)));
                } else if ("amp".equals(body)) {
                    rep = "&";
                } else if ("lt".equals(body)) {
                    rep = "<";
                } else if ("gt".equals(body)) {
                    rep = ">";
                } else if ("quot".equals(body)) {
                    rep = "\"";
                } else if ("apos".equals(body) || "#39".equals(body)) {
                    rep = "'";
                } else if ("nbsp".equals(body)) {
                    rep = " ";
                }
            } catch (Throwable ignored) {
                rep = null;
            }
            if (rep == null) {
                out.append(c);
                i++;
            } else {
                out.append(rep);
                i = semi + 1;
            }
        }
        return out.toString();
    }

    /** 对象里某个字段的数字（缺省 NaN）。 */
    static double num(Object root, String path) {
        return BotConfigJson.numOf(BotConfigJson.get(root, path));
    }

    /** 对象数组 → {@code List<Map>}（元素不是对象的丢掉）。 */
    static java.util.List<Map<String, Object>> objects(Object arr) {
        java.util.ArrayList<Map<String, Object>> out = new java.util.ArrayList<Map<String, Object>>();
        java.util.List<Object> list = BotConfigJson.asArray(arr);
        if (list == null) return out;
        for (int i = 0; i < list.size(); i++) {
            Map<String, Object> m = BotConfigJson.asObject(list.get(i));
            if (m != null) out.add(m);
        }
        return out;
    }

    static String readText(File f) {
        if (f == null || !f.isFile()) return null;
        FileInputStream in = null;
        try {
            in = new FileInputStream(f);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            String s = new String(out.toByteArray(), "UTF-8");
            return s.length() > 0 && s.charAt(0) == '\uFEFF' ? s.substring(1) : s;
        } catch (Throwable th) {
            return null;
        } finally {
            if (in != null) {
                try {
                    in.close();
                } catch (Throwable ignored) {
                    // 关不掉不影响已读到的内容
                }
            }
        }
    }

    private static String readAll(InputStream in) throws Exception {
        if (in == null) return null;
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                bos.write(buf, 0, n);
                if (bos.size() > 8 * 1024 * 1024) break;
            }
            return new String(bos.toByteArray(), "UTF-8");
        } finally {
            closeQuietly(in);
        }
    }

    private static void closeQuietly(InputStream in) {
        if (in == null) return;
        try {
            in.close();
        } catch (Throwable ignored) {
            // 连接马上回收
        }
    }

    /** 供子页在自己的 {@code build()} 里取宿主（拿 filesDir / 跑 UI 线程）。 */
    static Activity activityOf(Screen screen) {
        return screen == null ? null : screen.activity;
    }
}
