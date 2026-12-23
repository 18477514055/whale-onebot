package com.whaleonebot.ui;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 一个够用就好的 JSON 树：自己写的解析 + 序列化，只服务本面板。
 *
 * <p><b>为什么不用 org.json</b>：Android 的 {@code JSONObject} 不保证键顺序，数字一律落成
 * Double/Long 再写出来 —— 把一份 144 KB 的 config.json 过一遍 {@code JSONObject}，
 * 键序可能被重排、{@code 1794058396525} 这种整数可能变成科学计数法、{@code 0.2} 可能变
 * {@code 0.2} 或 {@code 0.20000000000000001}。本面板的硬要求是「只写回改动过的字段，
 * 其余原样保留」，所以这里做了两件事：
 *
 * <ul>
 *   <li>对象一律 {@link LinkedHashMap}，<b>插入顺序即键序</b>，写回时逐字照抄；</li>
 *   <li>数字存成 {@link Num}（原始字面量），没改过的数字<b>一个字符都不变</b>。</li>
 * </ul>
 *
 * <p>输出风格与 {@code JSON.stringify(x, null, 2)} 逐字符一致（2 空格缩进、空对象 {@code {}}
 * 与空数组 {@code []} 内联、非 ASCII 不转义）。所以「解析→不改→序列化」得到的文本与原文件
 * 相同，这正是「不动的地方不要动」的验证方式。
 */
public final class BotConfigJson {

    private BotConfigJson() {
    }

    /** JSON 的 null。用哨兵表示，好跟「这个键根本不存在」区分开。 */
    static final Object NULL = new Object() {
        @Override
        public String toString() {
            return "null";
        }
    };

    /** 路径查不到时的返回值。 */
    static final Object MISSING = new Object() {
        @Override
        public String toString() {
            return "<missing>";
        }
    };

    /**
     * 数字：保留原始字面量。
     *
     * <p>没改过的数字直接照抄 {@link #raw}；改过的数字由 {@link #numberText(double)} 生成，
     * 保证 {@code 0.75} 不会写成 {@code 0.75000000000000001}。
     */
    static final class Num {
        final String raw;

        Num(String raw) {
            this.raw = raw;
        }

        double asDouble() {
            try {
                return Double.parseDouble(raw);
            } catch (NumberFormatException e) {
                return 0d;
            }
        }

        long asLong() {
            return Math.round(asDouble());
        }

        @Override
        public String toString() {
            return raw;
        }
    }

    // ---------------------------------------------------------------- 类型判断

    static boolean isObject(Object v) {
        return v instanceof Map;
    }

    static boolean isArray(Object v) {
        return v instanceof List;
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> asObject(Object v) {
        return v instanceof Map ? (Map<String, Object>) v : null;
    }

    @SuppressWarnings("unchecked")
    static List<Object> asArray(Object v) {
        return v instanceof List ? (List<Object>) v : null;
    }

    /** 数字或数字字符串都收，返回 double；别的返回 NaN。 */
    static double numOf(Object v) {
        if (v instanceof Num) return ((Num) v).asDouble();
        if (v instanceof Number) return ((Number) v).doubleValue();
        if (v instanceof String) {
            try {
                return Double.parseDouble(((String) v).trim());
            } catch (NumberFormatException e) {
                return Double.NaN;
            }
        }
        return Double.NaN;
    }

    // ---------------------------------------------------------------- 路径读写

    /** 按 {@code a.b.c} 取；取不到返回 {@link #MISSING}。 */
    public static Object get(Object root, String path) {
        Object cur = root;
        int i = 0;
        while (true) {
            int dot = path.indexOf('.', i);
            String seg = dot < 0 ? path.substring(i) : path.substring(i, dot);
            if (!(cur instanceof Map)) return MISSING;
            Map<?, ?> m = (Map<?, ?>) cur;
            if (!m.containsKey(seg)) return MISSING;
            cur = m.get(seg);
            if (dot < 0) return cur;
            i = dot + 1;
        }
    }

    static boolean has(Object root, String path) {
        return get(root, path) != MISSING;
    }

    /** 按 {@code a.b.c} 写；中间层不存在就补一个空对象（补在末尾，不影响已有键序）。 */
    static void set(Object root, String path, Object value) {
        Map<String, Object> cur = asObject(root);
        if (cur == null) throw new IllegalArgumentException("JSON 根节点不是对象，无法写入");
        int i = 0;
        while (true) {
            int dot = path.indexOf('.', i);
            if (dot < 0) {
                cur.put(path.substring(i), value);
                return;
            }
            String seg = path.substring(i, dot);
            Map<String, Object> next = asObject(cur.get(seg));
            if (next == null) {
                next = new LinkedHashMap<String, Object>();
                cur.put(seg, next);
            }
            cur = next;
            i = dot + 1;
        }
    }

    /**
     * 安全字段判定：任何一段命中下面这些词就<b>整项不显示、不可编辑</b>。
     *
     * <p>这是面板的最后一道闸 —— 就算 schema 里误加了一条密钥字段，也到不了界面上。
     */
    static boolean isSecret(String path) {
        if (path == null || path.length() == 0) return true;
        // 非密钥白名单：路径字面含 "token" 但属于普通数值/省费策略配置，不能误吞。
        if ("tokenSaver.mode".equals(path)
                || "conversation.lifecycleRolloverInputTokens".equals(path)
                || "workingMemory.groupMaxTokens".equals(path)
                || "workingMemory.privateMaxTokens".equals(path)
                || "api.maxRunTokens".equals(path)
                || "api.contextWindowTokens".equals(path)) {
            return false;
        }
        String[] seg = path.split("\\.");
        for (int i = 0; i < seg.length; i++) {
            String k = seg[i].toLowerCase(Locale.US);
            if (k.indexOf("apikey") >= 0
                    || k.indexOf("token") >= 0
                    || k.indexOf("secret") >= 0
                    || k.indexOf("password") >= 0
                    || k.indexOf("passwd") >= 0
                    || k.indexOf("credential") >= 0
                    || k.indexOf("providerkeys") >= 0) {
                return true;
            }
        }
        return false;
    }

    // 不在载入或保存无关字段时迁移旧数据。第一列优先回显，第二列保留兼容。
    private static final String[][] ALIASES = {
            {"groupDefaults.randomPercent", "groupDefaults.replySliderPos", "群默认回复概率"},
            {"privateChat.replyCooldownSec", "privateChat.cooldownSec", "私聊回复冷却"},
            {"privateChat.maxBubbles", "privateChat.maxMessagesPerRun", "私聊气泡数"}
    };

    private static String[] alias(String path) {
        for (String[] pair : ALIASES) if (path.equals(pair[0]) || path.equals(pair[1])) return pair;
        return null;
    }

    static Object displayValue(Object doc, String path) {
        String[] pair = alias(path);
        if (pair == null) return get(doc, path);
        Object primary = get(doc, pair[0]);
        return Double.isNaN(numOf(primary)) ? get(doc, pair[1]) : primary;
    }

    static String aliasNotice(Object doc, String path) {
        String[] pair = alias(path);
        if (pair == null) return "";
        Object a = get(doc, pair[0]), b = get(doc, pair[1]);
        if (a != MISSING && b != MISSING && Double.compare(numOf(a), numOf(b)) != 0) {
            return pair[2] + "存在冲突：" + pair[0] + " = " + numericLabel(a) + "，" + pair[1] + " = " + numericLabel(b) + "。优先显示 "
                    + (Double.isNaN(numOf(a)) ? pair[1] : pair[0]) + "；不修改则保留两值。";
        }
        if (pair == ALIASES[0] && a == MISSING && b != MISSING) {
            return "这里显示旧值 replySliderPos。未设置 randomPercent 时核心回退到 store；修改本项后同步两键。";
        }
        return "";
    }

    private static String numericLabel(Object value) {
        double n = numOf(value);
        return Double.isFinite(n) ? pretty(n, 3) : "无效";
    }

    /** 仅用于明确编辑的叶子；不要把缺省 UI 值整批传入。 */
    static void setEdited(Object draft, String path, Object value) {
        for (int dot = path.indexOf('.'); dot >= 0; dot = path.indexOf('.', dot + 1)) {
            Object parent = get(draft, path.substring(0, dot));
            if (parent != MISSING && !isObject(parent)) throw new IllegalArgumentException("原配置结构异常，已停止写入：" + path);
        }
        String[] pair = alias(path);
        set(draft, path, value);
        if (pair != null) set(draft, path.equals(pair[0]) ? pair[1] : pair[0], value);
    }

    static String conflictingAliases(Object base, Object draft) {
        StringBuilder conflicts = new StringBuilder();
        for (String[] pair : ALIASES) {
            if (!aliasChanged(pair, base, draft)) continue;
            Object a = get(base, pair[0]), b = get(base, pair[1]);
            if (a != MISSING && b != MISSING && Double.compare(numOf(a), numOf(b)) != 0) {
                conflicts.append(pair[2]).append("：").append(pair[0]).append(" = ").append(numericLabel(a))
                        .append("，").append(pair[1]).append(" = ").append(numericLabel(b))
                        .append("。将统一为 ").append(numericLabel(get(draft, pair[0]))).append('\n');
            }
        }
        return conflicts.toString();
    }

    private static boolean aliasChanged(String[] pair, Object base, Object draft) {
        return !same(get(base, pair[0]), get(draft, pair[0])) || !same(get(base, pair[1]), get(draft, pair[1]));
    }

    /** 同步旧预设内单边给出的值；同一预设明确携带不同值时不猜测。 */
    static void syncPresetAliases(Object draft, Object patch) {
        for (String[] pair : ALIASES) {
            Object a = get(patch, pair[0]), b = get(patch, pair[1]);
            if (a == MISSING && b == MISSING) continue;
            if (a != MISSING && b != MISSING && Double.compare(numOf(a), numOf(b)) != 0)
                throw new IllegalArgumentException("预设中的" + pair[2] + "存在冲突，请先统一新旧键");
            Object value = a == MISSING ? b : a;
            if ((!(value instanceof Num) && !(value instanceof String)) || !Double.isFinite(numOf(value)))
                throw new IllegalArgumentException("预设中的" + pair[2] + "不是有效数字");
            setEdited(draft, pair[0], value);
        }
    }

    /** 只把 base → draft 的实际变化合入最新快照。映射逐键，数组整体；失败不改变任何入参。 */
    static Object mergeEdits(Object base, Object draft, String latestJson) {
        return mergeInto(base, draft, parse(latestJson, true));
    }

    private static Object mergeInto(Object base, Object draft, Object latest) {
        if (!isObject(base) || !isObject(draft) || !isObject(latest))
            throw new IllegalArgumentException("配置根节点不是对象，未写入");
        for (String[] pair : ALIASES) {
            if (!aliasChanged(pair, base, draft)) continue;
            // 别名是一项逻辑设置；即使一个键恰好等于初值，也不能吞掉它的并发修改。
            for (int i = 0; i < 2; i++) {
                Object now = get(latest, pair[i]);
                if (!same(now, get(base, pair[i])) && !same(now, get(draft, pair[i]))) throw conflict(pair[2]);
            }
        }
        return mergeNode(base, draft, latest, "");
    }

    private static IllegalArgumentException conflict(String path) {
        // 映射键可能是账号、群号或用户自定义文本，错误提示不拼路径。
        return new IllegalArgumentException("配置冲突：同一项已在别处修改，未写入。请核对后重新载入。");
    }

    /** 保存时才从真正的写前值计算逆操作；历史仅保留发生改变的分支，不留整份配置。 */
    static final class Change {
        private final Object before, after;
        private final Map<String, Change> children = new LinkedHashMap<>();

        Change(Object before, Object after) {
            if (isObject(after) && (isObject(before) || before == MISSING)) {
                this.before = before == MISSING ? MISSING : null;
                this.after = null;
                Map<String, Object> left = before == MISSING ? java.util.Collections.emptyMap() : asObject(before);
                Map<String, Object> right = asObject(after);
                java.util.Set<String> keys = new java.util.LinkedHashSet<>(left.keySet());
                keys.addAll(right.keySet());
                for (String key : keys) {
                    Object a = left.getOrDefault(key, MISSING), b = right.getOrDefault(key, MISSING);
                    if (!same(a, b)) children.put(key, new Change(a, b));
                }
            } else {
                this.before = deepCopy(before);
                this.after = deepCopy(after);
            }
        }

        boolean empty() { return children.isEmpty() && before == null && after == null; }

        /** 仅通过固定 schema 路径询问修改范围，不对外提供原值、任意键名或映射内容。 */
        boolean touches(String path) {
            Change current = this;
            for (String name : path.split("\\.")) {
                current = current.children.get(name);
                if (current == null) return false;
            }
            return true;
        }

        private Object restore(Object now) {
            if (after != null) {
                // 原对象被删后别人重新加了兄弟键：恢复已删除的键，不替换新对象。
                if (after == MISSING && isObject(before) && isObject(now)) {
                    return new Change(before, java.util.Collections.emptyMap()).restore(now);
                }
                if (!same(after, now)) throw conflict("");
                return deepCopy(before);
            }
            Map<String, Object> target = asObject(now);
            if (target == null) throw conflict("");
            for (Map.Entry<String, Change> entry : children.entrySet()) {
                String key = entry.getKey();
                Object value = entry.getValue().restore(target.getOrDefault(key, MISSING));
                if (value == MISSING) target.remove(key);
                else target.put(key, value);
            }
            // 仅当这个对象是本次新增且没有别人的新键时才清理空壳。
            return before == MISSING && target.isEmpty() ? MISSING : now;
        }
    }

    static final class Undo {
        final Change changes;
        private final Map<String, Object> aliasGuard = new LinkedHashMap<>();

        private Undo(Object previous, Object written) {
            changes = new Change(previous, written);
            for (String[] pair : ALIASES) if (aliasChanged(pair, previous, written)) {
                for (int i = 0; i < 2; i++) aliasGuard.put(pair[i], deepCopy(get(written, pair[i])));
            }
        }

        Object apply(String latestJson) {
            Object now = parse(latestJson, true);
            for (String path : aliasGuard.keySet()) if (!same(get(now, path), aliasGuard.get(path))) throw conflict(path);
            return changes.restore(now);
        }
    }

    static final class Prepared {
        final Object result;
        final Undo undo;

        Prepared(Object base, Object draft, String latestJson) {
            Object previous = parse(latestJson, true);
            result = mergeInto(base, draft, deepCopy(previous));
            undo = new Undo(previous, result);
        }
    }

    private static boolean same(Object a, Object b) {
        if (a == b) return true;
        if ((a instanceof Num || a instanceof Number) && (b instanceof Num || b instanceof Number)) {
            return a.toString().equals(b.toString());
        }
        if (isArray(a) && isArray(b)) {
            List<Object> left = asArray(a), right = asArray(b);
            if (left.size() != right.size()) return false;
            for (int i = 0; i < left.size(); i++) if (!same(left.get(i), right.get(i))) return false;
            return true;
        }
        if (isObject(a) && isObject(b)) {
            Map<String, Object> left = asObject(a), right = asObject(b);
            if (!left.keySet().equals(right.keySet())) return false;
            for (String key : left.keySet()) if (!same(left.get(key), right.get(key))) return false;
            return true;
        }
        return a != null && a.equals(b);
    }

    private static Object mergeNode(Object base, Object draft, Object now, String path) {
        if (same(base, draft) || same(draft, now)) return now;
        if (same(base, now)) return deepCopy(draft);
        if (!isObject(draft) || !isObject(now) || !(isObject(base) || base == MISSING)) throw conflict(path);
        Map<String, Object> old = base == MISSING ? java.util.Collections.emptyMap() : asObject(base);
        Map<String, Object> edits = asObject(draft), result = asObject(now);
        java.util.Set<String> keys = new java.util.LinkedHashSet<>(old.keySet());
        keys.addAll(edits.keySet());
        for (String key : keys) {
            Object value = mergeNode(old.getOrDefault(key, MISSING), edits.getOrDefault(key, MISSING),
                    result.getOrDefault(key, MISSING), path.isEmpty() ? key : path + "." + key);
            if (value == MISSING) result.remove(key);
            else result.put(key, value);
        }
        return now;
    }

    // ---------------------------------------------------------------- 深拷贝

    static Object deepCopy(Object v) {
        if (v instanceof Map) {
            LinkedHashMap<String, Object> out = new LinkedHashMap<String, Object>();
            for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) {
                out.put(String.valueOf(e.getKey()), deepCopy(e.getValue()));
            }
            return out;
        }
        if (v instanceof List) {
            ArrayList<Object> out = new ArrayList<Object>();
            List<?> l = (List<?>) v;
            for (int i = 0; i < l.size(); i++) out.add(deepCopy(l.get(i)));
            return out;
        }
        // String / Boolean / Num / NULL 都不可变，直接共享
        return v;
    }

    // ---------------------------------------------------------------- 解析

    public static Object parse(String text) {
        return parse(text, false);
    }

    private static Object parse(String text, boolean strict) {
        if (text == null) throw new IllegalArgumentException("配置文本是空的");
        String s = text;
        if (s.length() > 0 && s.charAt(0) == '\uFEFF') s = s.substring(1); // 去掉 BOM
        Reader r = new Reader(s, strict);
        Object v = r.readValue();
        r.skipWs();
        if (r.i != s.length()) throw r.error("JSON 结束后还有多余内容");
        return v;
    }

    private static final class Reader {
        private final String s;
        private final boolean strict;
        private static final java.util.regex.Pattern NUMBER = java.util.regex.Pattern.compile(
                "-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?");
        private int i;

        Reader(String s, boolean strict) {
            this.s = s;
            this.strict = strict;
        }

        IllegalArgumentException error(String msg) {
            int line = 1;
            int col = 1;
            int end = Math.min(i, s.length());
            for (int k = 0; k < end; k++) {
                if (s.charAt(k) == '\n') {
                    line++;
                    col = 1;
                } else {
                    col++;
                }
            }
            return new IllegalArgumentException(msg + "（第 " + line + " 行第 " + col + " 列）");
        }

        void skipWs() {
            while (i < s.length()) {
                char c = s.charAt(i);
                if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
                    i++;
                } else {
                    break;
                }
            }
        }

        Object readValue() {
            skipWs();
            if (i >= s.length()) throw error("JSON 意外结束");
            char c = s.charAt(i);
            switch (c) {
                case '{':
                    return readObject();
                case '[':
                    return readArray();
                case '"':
                    return readString();
                case 't':
                    expect("true");
                    return Boolean.TRUE;
                case 'f':
                    expect("false");
                    return Boolean.FALSE;
                case 'n':
                    expect("null");
                    return NULL;
                default:
                    return readNumber();
            }
        }

        private Map<String, Object> readObject() {
            LinkedHashMap<String, Object> out = new LinkedHashMap<String, Object>();
            i++; // {
            skipWs();
            if (i < s.length() && s.charAt(i) == '}') {
                i++;
                return out;
            }
            while (true) {
                skipWs();
                if (i >= s.length() || s.charAt(i) != '"') throw error("对象的键必须是带引号的字符串");
                String key = readString();
                if (strict && out.containsKey(key)) throw error("配置包含重复键，未写入");
                skipWs();
                if (i >= s.length() || s.charAt(i) != ':') throw error("键后面缺少冒号");
                i++;
                out.put(key, readValue());
                skipWs();
                if (i >= s.length()) throw error("对象没有闭合");
                char c = s.charAt(i);
                if (c == ',') {
                    i++;
                    continue;
                }
                if (c == '}') {
                    i++;
                    return out;
                }
                throw error("对象里只允许出现 , 或 }");
            }
        }

        private List<Object> readArray() {
            ArrayList<Object> out = new ArrayList<Object>();
            i++; // [
            skipWs();
            if (i < s.length() && s.charAt(i) == ']') {
                i++;
                return out;
            }
            while (true) {
                out.add(readValue());
                skipWs();
                if (i >= s.length()) throw error("数组没有闭合");
                char c = s.charAt(i);
                if (c == ',') {
                    i++;
                    continue;
                }
                if (c == ']') {
                    i++;
                    return out;
                }
                throw error("数组里只允许出现 , 或 ]");
            }
        }

        private String readString() {
            StringBuilder sb = new StringBuilder();
            i++; // 开头的引号
            while (true) {
                if (i >= s.length()) throw error("字符串没有闭合");
                char c = s.charAt(i++);
                if (c == '"') return sb.toString();
                if (strict && c < 0x20) throw error("字符串含未转义的控制字符");
                if (c != '\\') {
                    sb.append(c);
                    continue;
                }
                if (i >= s.length()) throw error("转义不完整");
                char e = s.charAt(i++);
                switch (e) {
                    case '"':
                        sb.append('"');
                        break;
                    case '\\':
                        sb.append('\\');
                        break;
                    case '/':
                        sb.append('/');
                        break;
                    case 'b':
                        sb.append('\b');
                        break;
                    case 'f':
                        sb.append('\f');
                        break;
                    case 'n':
                        sb.append('\n');
                        break;
                    case 'r':
                        sb.append('\r');
                        break;
                    case 't':
                        sb.append('\t');
                        break;
                    case 'u':
                        if (i + 4 > s.length()) throw error("\\u 转义不完整");
                        try {
                            sb.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                        } catch (NumberFormatException nfe) {
                            throw error("\\u 后面不是四位十六进制");
                        }
                        i += 4;
                        break;
                    default:
                        throw error("不认识的转义 \\" + e);
                }
            }
        }

        private Object readNumber() {
            int start = i;
            if (i < s.length() && (s.charAt(i) == '-' || s.charAt(i) == '+')) i++;
            boolean digit = false;
            while (i < s.length()) {
                char c = s.charAt(i);
                if (c >= '0' && c <= '9') {
                    digit = true;
                    i++;
                } else if (c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') {
                    i++;
                } else {
                    break;
                }
            }
            if (!digit) throw error("这里应该是一个数字");
            String literal = s.substring(start, i);
            if (strict && !NUMBER.matcher(literal).matches()) throw error("数字格式不正确");
            return new Num(literal);
        }

        private void expect(String word) {
            if (!s.startsWith(word, i)) throw error("这里应该是 " + word);
            i += word.length();
        }
    }

    // ---------------------------------------------------------------- 序列化

    public static String write(Object v) {
        StringBuilder sb = new StringBuilder(1 << 18);
        writeValue(sb, v, 0);
        return sb.toString();
    }

    private static void indent(StringBuilder sb, int depth) {
        for (int i = 0; i < depth; i++) sb.append("  ");
    }

    private static void writeValue(StringBuilder sb, Object v, int depth) {
        if (v == null || v == NULL) {
            sb.append("null");
            return;
        }
        if (v instanceof String) {
            writeString(sb, (String) v);
            return;
        }
        if (v instanceof Boolean) {
            sb.append(((Boolean) v).booleanValue() ? "true" : "false");
            return;
        }
        if (v instanceof Num) {
            sb.append(((Num) v).raw);
            return;
        }
        if (v instanceof Number) {
            sb.append(numberText(((Number) v).doubleValue()));
            return;
        }
        if (v instanceof Map) {
            Map<?, ?> m = (Map<?, ?>) v;
            if (m.isEmpty()) {
                sb.append("{}");
                return;
            }
            sb.append("{\n");
            int n = 0;
            for (Map.Entry<?, ?> e : m.entrySet()) {
                indent(sb, depth + 1);
                writeString(sb, String.valueOf(e.getKey()));
                sb.append(": ");
                writeValue(sb, e.getValue(), depth + 1);
                n++;
                if (n < m.size()) sb.append(',');
                sb.append('\n');
            }
            indent(sb, depth);
            sb.append('}');
            return;
        }
        if (v instanceof List) {
            List<?> l = (List<?>) v;
            if (l.isEmpty()) {
                sb.append("[]");
                return;
            }
            sb.append("[\n");
            for (int k = 0; k < l.size(); k++) {
                indent(sb, depth + 1);
                writeValue(sb, l.get(k), depth + 1);
                if (k + 1 < l.size()) sb.append(',');
                sb.append('\n');
            }
            indent(sb, depth);
            sb.append(']');
            return;
        }
        // 兜底：理论上到不了这里
        writeString(sb, String.valueOf(v));
    }

    private static void writeString(StringBuilder sb, String s) {
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"':
                    sb.append("\\\"");
                    break;
                case '\\':
                    sb.append("\\\\");
                    break;
                case '\b':
                    sb.append("\\b");
                    break;
                case '\f':
                    sb.append("\\f");
                    break;
                case '\n':
                    sb.append("\\n");
                    break;
                case '\r':
                    sb.append("\\r");
                    break;
                case '\t':
                    sb.append("\\t");
                    break;
                default:
                    if (c < 0x20) {
                        String hex = Integer.toHexString(c);
                        sb.append("\\u");
                        for (int k = hex.length(); k < 4; k++) sb.append('0');
                        sb.append(hex);
                    } else {
                        sb.append(c);
                    }
                    break;
            }
        }
        sb.append('"');
    }

    /** 数字 → 文本：整数值不加 .0，小数用最短的十进制写法（不走科学计数法）。 */
    static String numberText(double d) {
        if (Double.isNaN(d) || Double.isInfinite(d)) return "0";
        if (d == Math.rint(d) && Math.abs(d) < 1e15) return Long.toString((long) d);
        String s = Double.toString(d);
        if (s.indexOf('E') >= 0 || s.indexOf('e') >= 0) {
            s = BigDecimal.valueOf(d).stripTrailingZeros().toPlainString();
        }
        return s;
    }

    /** 显示用：最多 {@code maxDecimals} 位小数，去掉尾部多余的 0。 */
    static String pretty(double v, int maxDecimals) {
        if (Double.isNaN(v) || Double.isInfinite(v)) return "0";
        BigDecimal bd = BigDecimal.valueOf(v).setScale(maxDecimals, RoundingMode.HALF_UP);
        return bd.stripTrailingZeros().toPlainString();
    }
}
