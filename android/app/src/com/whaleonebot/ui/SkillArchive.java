package com.whaleonebot.ui;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.zip.CRC32;
import java.util.zip.DataFormatException;
import java.util.zip.Inflater;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/** 单技能的严格平铺格式。没有路径解析、文件系统写入或命令执行；只向预览接口交付文本。 */
final class SkillArchive {
    static final int MAX_ZIP = 128 * 1024;
    private static final String DOC = "SKILL.md", META = "skill.json";
    private static final Set<String> META_KEYS = new HashSet<>(Arrays.asList("id", "name", "version", "description",
            "author", "category", "homepage", "license", "allowedTools", "triggers", "instructions", "quarantined"));
    private final Map<String, Object> files = new LinkedHashMap<>();

    private static void require(boolean condition) throws IOException {
        if (!condition) throw new IOException("技能包不是单一的平铺文本包，或内容已损坏");
    }

    static int limit(String name) throws IOException {
        if (DOC.equals(name)) return 64 * 1024;
        if (META.equals(name)) return 32 * 1024;
        throw new IOException("仅允许 SKILL.md 和可选的 skill.json");
    }

    static byte[] bounded(InputStream input, int max) throws IOException {
        require(input != null);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int n;
        while ((n = input.read(chunk, 0, Math.min(chunk.length, max - out.size() + 1))) != -1) {
            require(n > 0 && n <= max - out.size());
            out.write(chunk, 0, n);
        }
        return out.toByteArray();
    }

    static String text(byte[] bytes) throws IOException {
        String s = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
        if (s.startsWith("\uFEFF")) s = s.substring(1);
        require(!s.trim().isEmpty());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            require((c >= 32 || c == '\n' || c == '\r' || c == '\t') && c != 127 && c != '\uFEFF' && c != '\uFFFD'
                    && !(c >= 0x202a && c <= 0x202e) && !(c >= 0x2066 && c <= 0x2069));
        }
        return s;
    }

    // 只接受清单顶层原样 ASCII 键，拒绝重复、转义键、嵌套对象和隐蔽的命令声明。
    // 具体 JSON 语法、类型及工具声明仍由运行端的统一预览解析器复核。
    private static void metadata(String text) throws IOException {
        String s = text.trim();
        require(s.startsWith("{") && s.endsWith("}"));
        Set<String> keys = new HashSet<>();
        int level = 0;
        for (int i = 1; i < s.length() - 1; i++) {
            char c = s.charAt(i);
            if (c == '"') {
                int start = ++i;
                while (i < s.length() && s.charAt(i) != '"') {
                    if (s.charAt(i) == '\\') i++;
                    i++;
                }
                require(i < s.length());
                int j = i + 1;
                while (j < s.length() && Character.isWhitespace(s.charAt(j))) j++;
                if (j < s.length() && s.charAt(j) == ':') {
                    String key = s.substring(start, i);
                    require(level == 0 && META_KEYS.contains(key) && keys.add(key));
                }
            } else if (c == '[') require(++level == 1);
            else if (c == ']') require(--level == 0);
            else require(c != '{' && c != '}');
        }
        require(level == 0 && keys.contains("id") && keys.contains("name"));
    }

    void add(String name, byte[] bytes) throws IOException {
        require(bytes.length <= limit(name) && !files.containsKey(name));
        String value = text(bytes);
        if (META.equals(name)) metadata(value);
        else {
            String doc = value.trim();
            require(!doc.startsWith("#!"));
            if (doc.startsWith("---\n") || doc.startsWith("---\r\n")) {
                Set<String> keys = new HashSet<>();
                String[] lines = doc.split("\r?\n");
                for (int i = 1; i < lines.length && !lines[i].trim().equals("---"); i++) {
                    String key = lines[i].trim().split(":", 2)[0].trim().toLowerCase(java.util.Locale.ROOT);
                    require(!key.matches("scripts?|hooks?|command|entrypoint|execute|bin|main|dependencies|runtime"));
                    if (key.matches("id|name|version|description|allowed-tools")) require(keys.add(key));
                }
            }
        }
        files.put(name, value);
    }

    Map<String, Object> finish() throws IOException {
        require(files.containsKey(DOC));
        return new LinkedHashMap<>(files);
    }

    static byte[] zip(Map<String, Object> input) throws IOException {
        require(input != null && input.size() <= 2);
        SkillArchive checked = new SkillArchive();
        for (Map.Entry<String, Object> file : input.entrySet()) {
            require(file.getValue() instanceof String);
            String value = (String)file.getValue();
            require(value.length() <= limit(file.getKey()) && StandardCharsets.UTF_8.newEncoder().canEncode(value));
            checked.add(file.getKey(), value.getBytes(StandardCharsets.UTF_8));
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (ZipOutputStream zip = new ZipOutputStream(out)) {
            for (Map.Entry<String, Object> file : checked.finish().entrySet()) {
                byte[] bytes = ((String)file.getValue()).getBytes(StandardCharsets.UTF_8);
                CRC32 crc = new CRC32(); crc.update(bytes);
                ZipEntry entry = new ZipEntry(file.getKey());
                entry.setMethod(ZipEntry.STORED);
                entry.setSize(bytes.length); entry.setCompressedSize(bytes.length); entry.setCrc(crc.getValue());
                zip.putNextEntry(entry); zip.write(bytes); zip.closeEntry();
            }
        }
        require(out.size() <= MAX_ZIP);
        return out.toByteArray();
    }

    private static int u16(byte[] a, int i) throws IOException {
        require(i >= 0 && i <= a.length - 2);
        return (a[i] & 255) | ((a[i + 1] & 255) << 8);
    }
    private static int i32(byte[] a, int i) throws IOException { return u16(a, i) | (u16(a, i + 2) << 16); }

    private static String entryName(byte[] data, int offset, int length, int extra) throws IOException {
        require((length == DOC.length() || length == META.length()) && offset + length + extra <= data.length);
        // 仅容许一种可选扩展时间戳，不接受 Unicode 别名、链接、加密或 ZIP64 扩展。
        int p = offset + length;
        if (extra > 0) require((extra == 9 || extra == 13 || extra == 17) && u16(data, p) == 0x5455 && u16(data, p + 2) == extra - 4);
        return new String(data, offset, length, StandardCharsets.US_ASCII);
    }

    private static byte[] inflate(byte[] input, int offset, int compressed, int size) throws IOException {
        Inflater inflater = new Inflater(true);
        try {
            inflater.setInput(input, offset, compressed);
            byte[] buffer = new byte[size + 1];
            int total = 0;
            while (!inflater.finished()) {
                int n = inflater.inflate(buffer, total, buffer.length - total);
                require(n > 0 || inflater.finished());
                total += n;
                require(total <= size);
            }
            require(total == size && inflater.getRemaining() == 0);
            return Arrays.copyOf(buffer, size);
        } catch (DataFormatException ex) { throw new IOException("ZIP 压缩数据无效", ex); }
        finally { inflater.end(); }
    }

    // ZipInputStream 不暴露中央目录的 Unix 链接位；逐项交叉核对两个头、实际消耗、CRC 与无缝边界。
    static Map<String, Object> unzip(InputStream input) throws IOException {
        byte[] a = bounded(input, MAX_ZIP);
        int end = a.length - 22;
        require(end >= 0 && i32(a, end) == 0x06054b50 && i32(a, end + 4) == 0 && u16(a, end + 20) == 0);
        int count = u16(a, end + 10), start = i32(a, end + 16);
        require(count >= 1 && count <= 2 && u16(a, end + 8) == count && start >= 0 && start <= end && i32(a, end + 12) == end - start);
        SkillArchive result = new SkillArchive();
        int local = 0, central = start;
        for (int i = 0; i < count; i++) {
            require(central + 46 <= end && i32(a, central) == 0x02014b50 && i32(a, central + 42) == local);
            int mode = u16(a, central + 40) & 0xf000;
            require((mode == 0 || mode == 0x8000) && (u16(a, central + 38) & 0x458) == 0);
            require(i32(a, central + 32) == 0 && u16(a, central + 6) <= 20);
            int flags = u16(a, central + 8), method = u16(a, central + 10);
            require((flags & ~0x0808) == 0 && (method == 0 || method == 8));
            int crc = i32(a, central + 16), compressed = i32(a, central + 20), size = i32(a, central + 24);
            int length = u16(a, central + 28), extra = u16(a, central + 30);
            String name = entryName(a, central + 46, length, extra);
            require(size > 0 && size <= limit(name) && compressed > 0 && compressed <= MAX_ZIP);
            require(local + 30 <= start && i32(a, local) == 0x04034b50 && u16(a, local + 4) == u16(a, central + 6)
                    && u16(a, local + 6) == flags && u16(a, local + 8) == method && i32(a, local + 10) == i32(a, central + 12));
            int localExtra = u16(a, local + 28);
            require(name.equals(entryName(a, local + 30, u16(a, local + 26), localExtra)));
            int body = local + 30 + length + localExtra;
            int next = body + compressed;
            require(next <= start);
            int sums = local + 14;
            if ((flags & 8) != 0) {
                require(i32(a, sums) == 0 && i32(a, sums + 4) == 0 && i32(a, sums + 8) == 0);
                require(next + 16 <= start && i32(a, next) == 0x08074b50);
                sums = next + 4; next += 16;
            }
            require(i32(a, sums) == crc && i32(a, sums + 4) == compressed && i32(a, sums + 8) == size);
            require(method != 0 || size == compressed);
            byte[] bytes = method == 0 ? Arrays.copyOfRange(a, body, body + size) : inflate(a, body, compressed, size);
            CRC32 check = new CRC32(); check.update(bytes);
            require((int)check.getValue() == crc);
            result.add(name, bytes);
            local = next;
            central += 46 + length + extra;
        }
        require(local == start && central == end);
        return result.finish();
    }
}
