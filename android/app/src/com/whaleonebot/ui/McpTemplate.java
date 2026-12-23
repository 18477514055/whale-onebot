package com.whaleonebot.ui;

import org.json.JSONObject;

import java.net.URI;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/** 公共模板只描述远程端点和调用限额。入库和机器人选用都重新校验，不复制原始配置。 */
final class McpTemplate {
    private McpTemplate() {}

    private static final Pattern PRIVATE = Pattern.compile(
            "(?i)token|secret|passw(?:or)?d|authorization|bearer|credential|cookie|session|api[-_]?key|private[-_]?key"
            + "|(?:^|[^a-z0-9])(?:sk-|ghp_|github_pat_|akia|eyJ)|[a-z0-9]{25,}|[0-9]{9,}");

    static String id(String id) {
        if (!id.matches("[a-z][a-z0-9-]{0,47}") || PRIVATE.matcher(id).find())
            throw new IllegalArgumentException("标识用小写字母开头，可用数字和短横线，最多 48 位。请勿填写凭据或账号。");
        return id;
    }

    static String name(String name) {
        if (name.trim().isEmpty() || !name.matches("[\\p{L}\\p{N} ._()（）·-]{1,64}") || PRIVATE.matcher(name).find())
            throw new IllegalArgumentException("请填写简短服务名，不要填写链接、凭据或账号。");
        return name;
    }

    private static String endpoint(String text) {
        URI uri;
        try { uri = URI.create(text); }
        catch (IllegalArgumentException e) { throw new IllegalArgumentException("请填写完整的 HTTPS 地址。"); }
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
        // 不解析 DNS、不发测试请求。拒绝 IP 字面量、非规范 authority 和常见本地域名。
        int port = uri.getPort();
        String authority = host + (port == -1 ? "" : ":" + port);
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.isOpaque() || host.length() > 253
                || !host.matches("(?:[a-z0-9][a-z0-9-]{0,62}\\.)+[a-z]{2,63}")
                || host.matches(".*\\.(?:localhost|local|internal|lan|home|arpa|onion)")
                || !authority.equalsIgnoreCase(uri.getRawAuthority()) || port == 0 || port > 65535
                || uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null
                || PRIVATE.matcher(text).find())
            throw new IllegalArgumentException("仅支持 HTTPS 公共域名，不含账号、凭据、查询参数或片段。");
        // 不接受带签名、租户 ID、令牌或转义字符的私有路径。
        String path = uri.getRawPath();
        if (!path.matches("(?i)(?:/(?:api|v[0-9]{1,2}|mcp|sse|http|streamable-http|stream|gateway|tools|rpc|events|server|remote)){0,6}/?"))
            throw new IllegalArgumentException("请使用公共服务路径，如 /mcp、/api/v1/mcp 或 /sse，不要填写私有路径。");
        return "https://" + authority + path;
    }

    private static int limit(Object value, int min, int max, String label) {
        if (!(value instanceof Integer || value instanceof Long) || ((Number)value).longValue() < min
                || ((Number)value).longValue() > max)
            throw new IllegalArgumentException(label + "需为 " + min + "～" + max + " 的整数。");
        return ((Number)value).intValue();
    }

    static JSONObject payload(String url, String transport, Object timeout, Object calls) throws Exception {
        if (!"http".equals(transport) && !"sse".equals(transport))
            throw new IllegalArgumentException("仅支持远程 HTTP 或 SSE 服务。");
        return new JSONObject().put("transport", transport).put("url", endpoint(url))
                .put("timeoutMs", limit(timeout, 1000, 120000, "超时毫秒数"))
                .put("maxCallsPerMinute", limit(calls, 1, 120, "每分钟调用上限"));
    }

    /** 仅供打包的精选目录；启用、挂载、凭据占位等不属于公共模板。 */
    static JSONObject curated(JSONObject item) throws Exception {
        JSONObject config = item.getJSONObject("config");
        String transport = config.getString("transport");
        if (!transport.equals(item.getString("transport")) || !id(item.getString("id")).equals(config.getString("id"))
                || config.has("command") || config.has("args") || config.has("env") || config.has("cwd"))
            throw new IllegalArgumentException("不是可共享的远程端点");
        String url = config.getString("url");
        // 当前内置目录只有此条带空查询占位；非空凭据或其他参数一律不导入。
        if ("https://mcp.tavily.com/mcp/?tavilyApiKey=".equals(url)) url = "https://mcp.tavily.com/mcp/";
        return payload(url, transport, config.get("timeoutMs"), config.get("maxCallsPerMinute"));
    }

    static Map<String, Object> selected(JSONObject row) throws Exception {
        if (!(row.opt("id") instanceof String)) throw new IllegalArgumentException("服务标识无效");
        if (row.has("name")) name(row.getString("name"));
        JSONObject p = row.getJSONObject("payload");
        if (p.length() != 4 || !(p.opt("url") instanceof String) || !(p.opt("transport") instanceof String))
            throw new IllegalArgumentException("模板字段不符合远程服务规范");
        JSONObject clean = payload(p.getString("url"), p.getString("transport"), p.opt("timeoutMs"), p.opt("maxCallsPerMinute"));
        Map<String,Object> result = new LinkedHashMap<>();
        result.put("id", id(row.getString("id")));
        result.put("enabled", Boolean.FALSE);
        result.put("toolMounting", "meta");
        for (String field : new String[]{"transport", "url", "timeoutMs", "maxCallsPerMinute"})
            result.put(field, clean.get(field));
        return result;
    }
}
