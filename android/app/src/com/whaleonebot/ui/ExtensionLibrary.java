package com.whaleonebot.ui;

import android.content.Context;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Set;
import java.util.TreeSet;
import java.util.regex.Pattern;

/** App-private definitions only. No bot configuration, grant or login is stored here. */
final class ExtensionLibrary {
    private ExtensionLibrary() {}
    private static final int LIMIT = 8 * 1024 * 1024;
    private static final Pattern SECRET = Pattern.compile("(?i)-----BEGIN [^\\n]*PRIVATE KEY|WROOM1\\.|\\b(?:bearer\\s+\\S+|(?:sk-|ghp_|github_pat_|AKIA)[A-Za-z0-9_-]{12,})|(?:password|api[_-]?key|secret|cookie|ownerKey|access[_-]?token|authorization|sessdata|bili_jct|口令|密码|密钥|令牌)[\"']?\\s*[:=：]\\s*\\S+|https?://[^/\\s]+@");
    private static final Pattern PRIVATE_FIELD = Pattern.compile("(?i)(?:password|secret|cookie|authorization|api[_-]?key|token|ownerKey|access[_-]?token|refresh[_-]?token|login|credentials|privateKey|session|toolGrants|perChat|accountIds|chatKeys|scopeId)");

    private static void check(boolean ok) throws IOException {
        if (!ok) throw new IOException("扩展库数据无效或已变化，请刷新后重试");
    }
    private static void local(String kind) throws IOException {
        check("plugins".equals(kind) || "mcp".equals(kind) || "skills".equals(kind));
        if (RemoteBridge.isRemote() || BotRegistry.isRemoteMode()) throw new IOException("请在扩展库所在设备操作");
    }
    private static String read(InputStream in, int limit) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        for (int n; (n = in.read(buf)) != -1;) {
            check(out.size() + n <= limit);
            out.write(buf,0,n);
        }
        return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(out.toByteArray())).toString();
    }
    static JSONObject catalog(Context c, String kind) throws Exception {
        local(kind);
        try (InputStream in = c.getAssets().open("extension-catalog/" + kind + ".json")) {
            return new JSONObject(read(in, 512 * 1024));
        }
    }
    private static File file(Context c, String kind) throws IOException {
        local(kind);
        File directory = new File(c.getFilesDir().getCanonicalFile(), "extension-library");
        check(directory.equals(directory.getCanonicalFile()));
        return new File(directory, kind + ".json");
    }
    private static void canonical(Object value, StringBuilder out, int depth) throws Exception {
        check(depth <= 16);
        if (value instanceof JSONObject) {
            JSONObject obj = (JSONObject)value;
            TreeSet<String> keys = new TreeSet<>();
            for (Iterator<String> it = obj.keys(); it.hasNext();) keys.add(it.next());
            out.append('{');
            for (String key : keys) {
                Object child = obj.get(key);
                check(!PRIVATE_FIELD.matcher(key).matches());
                if ("env".equalsIgnoreCase(key) || "headers".equalsIgnoreCase(key))
                    check(child instanceof JSONObject && ((JSONObject)child).length() == 0);
                out.append(JSONObject.quote(key)).append(':');
                canonical(child, out, depth + 1);
                out.append(',');
            }
            out.append('}');
        } else if (value instanceof JSONArray) {
            JSONArray ary = (JSONArray)value;
            out.append('[');
            for (int i=0; i<ary.length(); i++) { canonical(ary.get(i), out, depth + 1); out.append(','); }
            out.append(']');
        } else if (value instanceof String) {
            String s=(String)value;
            if (s.indexOf(0)>=0 || SECRET.matcher(s).find()) throw new IOException("请移除凭据、邀请码或私密配置后再加入扩展库");
            out.append(JSONObject.quote(s));
        } else if (value instanceof Number) out.append(JSONObject.numberToString((Number)value));
        else { check(value == JSONObject.NULL || value instanceof Boolean); out.append(value); }
    }
    private static String digest(String kind, JSONObject row) throws Exception {
        check(row.length()==4 && row.get("id") instanceof String && row.getString("id").matches("[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}"));
        check(row.get("name") instanceof String && !row.getString("name").trim().isEmpty() && row.getString("name").length()<=180);
        check(row.get("description") instanceof String && row.getString("description").length()<=4096 && row.getJSONObject("payload").length()>0);
        if ("mcp".equals(kind)) McpTemplate.selected(row);
        StringBuilder text = new StringBuilder(kind);
        canonical(row,text,0);
        byte[] data = text.toString().getBytes(StandardCharsets.UTF_8);
        check(data.length <= 256*1024);
        StringBuilder result = new StringBuilder();
        for(byte b:MessageDigest.getInstance("SHA-256").digest(data))result.append(Integer.toHexString(256+(b&255)).substring(1));
        return result.toString();
    }
    static synchronized List<JSONObject> list(Context c, String kind) throws Exception {
        File target=file(c,kind);
        List<JSONObject> rows=new ArrayList<>();
        if (Files.notExists(target.toPath(),LinkOption.NOFOLLOW_LINKS)) return rows;
        check(Files.isRegularFile(target.toPath(),LinkOption.NOFOLLOW_LINKS));
        JSONObject doc;
        try(InputStream in=Files.newInputStream(target.toPath(),LinkOption.NOFOLLOW_LINKS)) { doc=new JSONObject(read(in,LIMIT)); }
        check(doc.getInt("schema")==1 && kind.equals(doc.getString("kind")));
        JSONArray array = doc.getJSONArray("items");
        Set<String> ids=new HashSet<>();
        check(array.length()<=256);
        for(int i=0;i<array.length();i++) {
            JSONObject row=array.getJSONObject(i);
            String stamp=row.getString("digest"); row.remove("digest");
            check(stamp.equals(digest(kind,row)) && ids.add(row.getString("id")));
            rows.add(row.put("digest",stamp));
        }
        return rows;
    }
    static synchronized void put(Context c,String kind,String id,String name,String description,JSONObject payload,String expectedDigest) throws Exception {
        local(kind);
        check(payload!=null && expectedDigest!=null);
        JSONObject row=new JSONObject().put("id",id).put("name",name).put("description",description==null?"":description)
                .put("payload",new JSONObject(payload.toString()));
        row.put("digest",digest(kind,row));
        change(c,kind,id,row,expectedDigest);
    }
    static synchronized void remove(Context c,String kind,String id,String expectedDigest) throws Exception {
        check(expectedDigest!=null && !expectedDigest.isEmpty());
        change(c,kind,id,null,expectedDigest);
    }
    private static void change(Context c,String kind,String id,JSONObject replacement,String expected) throws Exception {
        List<JSONObject> rows=list(c,kind);
        int index=0;
        while(index<rows.size()&&!rows.get(index).getString("id").equals(id))index++;
        if(index==rows.size()) check(expected.isEmpty()&&replacement!=null&&index<256);
        else { check(rows.get(index).getString("digest").equals(expected)); rows.remove(index); }
        if(replacement!=null)rows.add(index,replacement);
        JSONArray items=new JSONArray();for(JSONObject row:rows)items.put(row);
        byte[] data=new JSONObject().put("schema",1).put("kind",kind).put("items",items).toString().getBytes(StandardCharsets.UTF_8);
        check(data.length<=LIMIT);
        File target=file(c,kind), directory=target.getParentFile();
        Files.createDirectories(directory.toPath());
        File tmp=File.createTempFile("library-", ".tmp", directory);
        try {
            try(FileOutputStream stream=new FileOutputStream(tmp)){stream.write(data);stream.getFD().sync();}
            local(kind);
            Files.move(tmp.toPath(),target.toPath(),StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING);
        } finally { Files.deleteIfExists(tmp.toPath()); }
    }
}
