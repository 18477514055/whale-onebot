package com.whaleonebot.ui;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.SharedPreferences;
import android.graphics.Typeface;
import android.net.Uri;
import android.webkit.MimeTypeMap;

import com.whaleonebot.net.MirrorFetch;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.List;
import java.util.Locale;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * 主题、多字体（零 APK 增重按需下载 + 本地导入）与自定义背景（静图 / PNG / GIF / 视频）的持久化。
 *
 * <p>自定义背景原样转存至 App 私有目录 {@code getFilesDir()/ui/background.<ext>}，
 * 完整保留 GIF 动图帧与 MP4/WebM 视频流，不再压扁为 PNG。
 */
final class ThemeStore {

    private static final String PREFS = "whaleonebot.ui";
    private static final String K_THEME = "theme";
    private static final String K_CUSTOM = "bg.custom";
    private static final String K_BG_FILE = "bg.file";
    private static final String K_BG_KIND = "bg.kind"; // image | gif | video
    private static final String K_BG_OVERLAY = "bg.overlay"; // 15..92
    private static final String K_CARD_OPACITY = "card.opacity"; // 45..100
    private static final String K_BG_PAUSED = "bg.paused";
    private static final String K_FONT_ID = "font.id";
    private static final String K_CUSTOM_FONT_FILE = "font.custom.file";

    static final String BG_IMAGE = "image";
    static final String BG_GIF = "gif";
    static final String BG_VIDEO = "video";

    static final String FONT_DEFAULT = "lxgw-wenkai";
    static final String FONT_SYSTEM = "system";
    static final String FONT_CUSTOM = "custom";

    private static final long MAX_BG_BYTES = 120L * 1024 * 1024;
    private static final long MAX_FONT_BYTES = 60L * 1024 * 1024;

    static final class FontSpec {
        final String id;
        final String name;
        final String desc;
        final String downloadUrl;
        final boolean isZip;
        final String zipEntryHint;

        FontSpec(String id, String name, String desc, String downloadUrl, boolean isZip, String zipEntryHint) {
            this.id = id;
            this.name = name;
            this.desc = desc;
            this.downloadUrl = downloadUrl;
            this.isZip = isZip;
            this.zipEntryHint = zipEntryHint;
        }
    }

    static final FontSpec[] FONT_SPECS = {
            new FontSpec("lxgw-wenkai", "霞鹜文楷（推荐默认 · 圆润飘逸）",
                    "柔和圆润带手写楷风笔意，按需下载约 13 MB（SIL OFL 1.1）",
                    "https://github.com/lxgw/LxgwWenKai-Lite/releases/download/v1.530/LXGWWenKaiLite-Regular.ttf",
                    false, ""),
            new FontSpec("smiley-sans", "得意黑（灵动倾斜）",
                    "倾斜手写几何风格，按需下载约 5.5 MB（SIL OFL 1.1）",
                    "https://github.com/atelier-anchor/smiley-sans/releases/download/v2.0.1/smiley-sans-v2.0.1.zip",
                    true, ".ttf"),
            new FontSpec("zhuque-fangsong", "朱雀仿宋（典雅书卷）",
                    "清秀书卷仿宋，按需下载约 5.5 MB（SIL OFL 1.1）",
                    "https://github.com/TrionesType/zhuque/releases/download/v0.212/ZhuqueFangsong-v0.212.zip",
                    true, ".ttf"),
            new FontSpec("chill-round", "寒蝉全圆体（现代柔圆）",
                    "现代 Q 弹圆体，按需下载完整字族包（SIL OFL 1.1）",
                    "https://github.com/Warren2060/ChillRoundGothic/releases/download/v3.750/ChillRoundGothic.v3.75.zip",
                    true, "regular"),
            new FontSpec(FONT_SYSTEM, "系统默认无衬线",
                    "零下载开销，使用系统原生字体",
                    "", false, "")
    };

    private final SharedPreferences sp;
    private final File dir;
    private final File fontDir;

    private String themeId;
    private boolean custom;
    private String bgFileName;
    private String bgKind;
    private int bgOverlayOpacity;
    private int cardOpacity;
    private boolean bgMotionPaused;
    private String fontId;
    private String customFontFileName;

    ThemeStore(Activity a) {
        sp = a.getSharedPreferences(PREFS, Activity.MODE_PRIVATE);
        dir = new File(a.getFilesDir(), "ui");
        fontDir = new File(dir, "fonts");
        themeId = sp.getString(K_THEME, Theme.DEFAULT_ID);
        custom = sp.getBoolean(K_CUSTOM, false);
        bgFileName = sp.getString(K_BG_FILE, "background.png");
        bgKind = sp.getString(K_BG_KIND, BG_IMAGE);
        bgOverlayOpacity = clamp(sp.getInt(K_BG_OVERLAY, 50), 15, 92);
        cardOpacity = clamp(sp.getInt(K_CARD_OPACITY, 82), 45, 100);
        bgMotionPaused = sp.getBoolean(K_BG_PAUSED, false);
        fontId = sp.getString(K_FONT_ID, FONT_DEFAULT);
        customFontFileName = sp.getString(K_CUSTOM_FONT_FILE, "");

        if (custom && !bgFile().isFile()) {
            File legacy = new File(dir, "background.png");
            if (legacy.isFile()) {
                bgFileName = "background.png";
                bgKind = BG_IMAGE;
            } else {
                custom = false;
                sp.edit().putBoolean(K_CUSTOM, false).apply();
            }
        }
    }

    private static int clamp(int v, int lo, int hi) {
        return Math.max(lo, Math.min(hi, v));
    }

    Theme theme() {
        return Theme.byId(themeId);
    }

    void setTheme(String id) {
        themeId = Theme.byId(id).id;
        sp.edit().putString(K_THEME, themeId).apply();
    }

    File bgFile() {
        return new File(dir, bgFileName == null || bgFileName.isEmpty() ? "background.png" : bgFileName);
    }

    boolean hasCustomBg() {
        return custom && bgFile().isFile();
    }

    String bgKind() {
        return bgKind == null ? BG_IMAGE : bgKind;
    }

    int bgOverlayOpacity() {
        return bgOverlayOpacity;
    }

    void setBgOverlayOpacity(int pct) {
        bgOverlayOpacity = clamp(pct, 15, 92);
        sp.edit().putInt(K_BG_OVERLAY, bgOverlayOpacity).apply();
    }

    int cardOpacity() {
        return cardOpacity;
    }

    void setCardOpacity(int pct) {
        cardOpacity = clamp(pct, 45, 100);
        sp.edit().putInt(K_CARD_OPACITY, cardOpacity).apply();
    }

    boolean bgMotionPaused() {
        return bgMotionPaused;
    }

    void setBgMotionPaused(boolean paused) {
        bgMotionPaused = paused;
        sp.edit().putBoolean(K_BG_PAUSED, paused).apply();
    }

    String fontId() {
        return fontId == null || fontId.isEmpty() ? FONT_DEFAULT : fontId;
    }

    void setFontId(String id) {
        fontId = (id == null || id.isEmpty()) ? FONT_SYSTEM : id;
        sp.edit().putString(K_FONT_ID, fontId).apply();
    }

    File fontFile(String id) {
        if (FONT_CUSTOM.equals(id)) {
            if (customFontFileName == null || customFontFileName.isEmpty()) return null;
            return new File(fontDir, customFontFileName);
        }
        File ttf = new File(fontDir, id + ".ttf");
        if (ttf.isFile() && ttf.length() > 1024) return ttf;
        File otf = new File(fontDir, id + ".otf");
        if (otf.isFile() && otf.length() > 1024) return otf;
        return null;
    }

    boolean isFontAvailable(String id) {
        if (FONT_SYSTEM.equals(id)) return true;
        File f = fontFile(id);
        return f != null && f.isFile() && f.length() > 1024;
    }

    boolean hasCustomFont() {
        return isFontAvailable(FONT_CUSTOM);
    }

    Typeface loadActiveTypeface() {
        String id = fontId();
        if (FONT_SYSTEM.equals(id)) return null;
        File f = fontFile(id);
        if (f == null || !f.isFile()) return null;
        try {
            return Typeface.createFromFile(f);
        } catch (Throwable ignored) {
            return null;
        }
    }

    void clearCustomBg() {
        custom = false;
        sp.edit().putBoolean(K_CUSTOM, false).apply();
        clearBgFiles();
    }

    private void clearBgFiles() {
        if (!dir.isDirectory()) return;
        File[] kids = dir.listFiles();
        if (kids == null) return;
        for (File f : kids) {
            if (f.isFile() && f.getName().startsWith("background.")) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    /**
     * 原样流式导入静图（JPG/PNG/WebP）、动图（GIF/WebP）或视频（MP4/WebM）到私有目录。
     * 必须在后台线程调用！
     */
    String importBackground(ContentResolver cr, Uri uri) throws IOException {
        String mime = cr.getType(uri);
        String ext = guessExt(mime, uri);
        String kind = classifyKind(mime, ext);

        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("无法创建目录");
        File tmp = new File(dir, "background.part");
        long total = 0;
        byte[] head = new byte[16];
        int headLen = 0;
        try (InputStream in = cr.openInputStream(uri);
             FileOutputStream out = new FileOutputStream(tmp)) {
            if (in == null) throw new IOException("无法打开所选文件");
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) {
                if (headLen < head.length) {
                    int take = Math.min(head.length - headLen, n);
                    System.arraycopy(buf, 0, head, headLen, take);
                    headLen += take;
                }
                total += n;
                if (total > MAX_BG_BYTES) {
                    throw new IOException("背景文件超过 120 MB 上限");
                }
                out.write(buf, 0, n);
            }
            out.getFD().sync();
        } catch (IOException ex) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw ex;
        }
        if (total < 16) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw new IOException("文件为空或不可读");
        }
        // 魔数二次校验：识别 GIF87a/GIF89a、MP4(ftyp)、WebM(1A 45 DF A3)
        if (headLen >= 6 && head[0] == 'G' && head[1] == 'I' && head[2] == 'F') {
            ext = ".gif";
            kind = BG_GIF;
        } else if (headLen >= 8 && head[4] == 'f' && head[5] == 't' && head[6] == 'y' && head[7] == 'p') {
            ext = ".mp4";
            kind = BG_VIDEO;
        } else if (headLen >= 4 && (head[0] & 0xFF) == 0x1A && (head[1] & 0xFF) == 0x45
                && (head[2] & 0xFF) == 0xDF && (head[3] & 0xFF) == 0xA3) {
            ext = ".webm";
            kind = BG_VIDEO;
        }

        clearBgFiles();
        String finalName = "background" + ext;
        File dst = new File(dir, finalName);
        if (!tmp.renameTo(dst)) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw new IOException("写入背景文件失败");
        }
        bgFileName = finalName;
        bgKind = kind;
        custom = true;
        sp.edit()
                .putBoolean(K_CUSTOM, true)
                .putString(K_BG_FILE, finalName)
                .putString(K_BG_KIND, kind)
                .apply();
        return kind;
    }

    /** 导入用户本机 .ttf / .otf 字体文件（后台线程调用）。 */
    void importCustomFont(ContentResolver cr, Uri uri) throws IOException {
        if (!fontDir.isDirectory() && !fontDir.mkdirs()) throw new IOException("无法创建字体目录");
        String pathStr = uri.getLastPathSegment() == null ? "" : uri.getLastPathSegment().toLowerCase(Locale.US);
        String ext = pathStr.endsWith(".otf") ? ".otf" : ".ttf";
        File tmp = new File(fontDir, "custom.part");
        long total = 0;
        try (InputStream in = cr.openInputStream(uri);
             FileOutputStream out = new FileOutputStream(tmp)) {
            if (in == null) throw new IOException("无法打开字体文件");
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (total > MAX_FONT_BYTES) throw new IOException("字体文件超过 60 MB 上限");
                out.write(buf, 0, n);
            }
            out.getFD().sync();
        } catch (IOException ex) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw ex;
        }
        // 验证 Android Typeface 可正常加载
        try {
            Typeface tf = Typeface.createFromFile(tmp);
            if (tf == null) throw new IOException("不是有效的 TTF/OTF 字体");
        } catch (Throwable e) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw new IOException("字体格式不受支持（请选用 .ttf 或 .otf 文件）");
        }
        String finalName = "custom" + ext;
        File dst = new File(fontDir, finalName);
        //noinspection ResultOfMethodCallIgnored
        dst.delete();
        if (!tmp.renameTo(dst)) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw new IOException("保存字体失败");
        }
        customFontFileName = finalName;
        fontId = FONT_CUSTOM;
        sp.edit().putString(K_CUSTOM_FONT_FILE, finalName).putString(K_FONT_ID, FONT_CUSTOM).apply();
    }

    /** 经国内镜像池按需下载开源 OFL 字体到私有目录（后台线程调用）。 */
    void downloadFont(FontSpec spec) throws IOException {
        if (spec == null || spec.downloadUrl == null || spec.downloadUrl.isEmpty()) {
            throw new IOException("该字体无需下载");
        }
        if (!fontDir.isDirectory() && !fontDir.mkdirs()) throw new IOException("无法创建字体目录");
        List<String> prefixes = MirrorFetch.orderedPrefixes();
        IOException lastErr = null;
        File tmp = new File(fontDir, spec.id + ".dl");
        for (int i = 0; i < prefixes.size(); i++) {
            String prefix = prefixes.get(i);
            String fullUrl = prefix + spec.downloadUrl;
            boolean isOfficial = prefix.isEmpty();
            try {
                downloadUrlToFile(fullUrl, tmp, isOfficial);
                if (isOfficial) MirrorFetch.recordSuccessPrefix("");
                else MirrorFetch.recordSuccessPrefix(prefix);
                lastErr = null;
                break;
            } catch (IOException ex) {
                if (isOfficial) MirrorFetch.markOfficialFailed();
                lastErr = ex;
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        }
        if (lastErr != null || !tmp.isFile()) {
            throw lastErr != null ? lastErr : new IOException("字体下载失败");
        }
        try {
            File target;
            if (spec.isZip) {
                target = extractFontFromZip(tmp, spec);
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            } else {
                target = new File(fontDir, spec.id + ".ttf");
                //noinspection ResultOfMethodCallIgnored
                target.delete();
                if (!tmp.renameTo(target)) throw new IOException("保存字体失败");
            }
            Typeface tf = Typeface.createFromFile(target);
            if (tf == null) throw new IOException("字体文件校验失败");
            setFontId(spec.id);
        } catch (IOException ex) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw ex;
        }
    }

    private File extractFontFromZip(File zipFile, FontSpec spec) throws IOException {
        String hint = spec.zipEntryHint == null ? "" : spec.zipEntryHint.toLowerCase(Locale.US);
        File bestOut = null;
        try (ZipInputStream zin = new ZipInputStream(new BufferedInputStream(new java.io.FileInputStream(zipFile)))) {
            ZipEntry e;
            byte[] buf = new byte[65536];
            while ((e = zin.getNextEntry()) != null) {
                if (e.isDirectory()) continue;
                String name = e.getName().toLowerCase(Locale.US);
                boolean isFont = name.endsWith(".ttf") || name.endsWith(".otf");
                if (!isFont) continue;
                boolean preferred = hint.isEmpty() || name.contains(hint);
                if (!preferred && bestOut != null) continue;
                String ext = name.endsWith(".otf") ? ".otf" : ".ttf";
                File out = new File(fontDir, spec.id + ext);
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    int n;
                    while ((n = zin.read(buf)) > 0) fos.write(buf, 0, n);
                }
                bestOut = out;
                if (preferred) break;
            }
        }
        if (bestOut == null || !bestOut.isFile()) throw new IOException("压缩包中未找到 TTF/OTF 字体文件");
        return bestOut;
    }

    private static void downloadUrlToFile(String urlStr, File dst, boolean isOfficial) throws IOException {
        URL url = new URL(urlStr);
        for (int hops = 0; hops < 6; hops++) {
            HttpURLConnection c = (HttpURLConnection) url.openConnection();
            try {
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(isOfficial ? MirrorFetch.OFFICIAL_CONNECT_TIMEOUT_MS : MirrorFetch.MIRROR_CONNECT_TIMEOUT_MS);
                c.setReadTimeout(45000);
                c.setRequestProperty("User-Agent", "WhaleOneBot-Android");
                int code = c.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String loc = c.getHeaderField("Location");
                    if (loc == null) throw new IOException("Empty redirect");
                    url = new URL(url, loc);
                    continue;
                }
                if (code != 200) throw new IOException("HTTP " + code);
                long total = 0;
                try (InputStream in = c.getInputStream();
                     FileOutputStream out = new FileOutputStream(dst)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        total += n;
                        if (total > MAX_FONT_BYTES) throw new IOException("字体包超过 60 MB 限制");
                        out.write(buf, 0, n);
                    }
                    out.getFD().sync();
                }
                return;
            } finally {
                c.disconnect();
            }
        }
        throw new IOException("重定向次数过多");
    }

    private static String guessExt(String mime, Uri uri) {
        if (mime != null) {
            String m = mime.toLowerCase(Locale.US);
            if (m.contains("gif")) return ".gif";
            if (m.contains("webm")) return ".webm";
            if (m.contains("mp4")) return ".mp4";
            if (m.contains("webp")) return ".webp";
            if (m.contains("png")) return ".png";
            if (m.contains("jpeg") || m.contains("jpg")) return ".jpg";
            String fromMime = MimeTypeMap.getSingleton().getExtensionFromMimeType(m);
            if (fromMime != null && !fromMime.isEmpty()) return "." + fromMime.toLowerCase(Locale.US);
        }
        String seg = uri == null || uri.getLastPathSegment() == null ? "" : uri.getLastPathSegment().toLowerCase(Locale.US);
        for (String e : new String[]{".mp4", ".webm", ".gif", ".webp", ".png", ".jpg", ".jpeg"}) {
            if (seg.endsWith(e)) return e;
        }
        return ".png";
    }

    private static String classifyKind(String mime, String ext) {
        if ((mime != null && mime.toLowerCase(Locale.US).startsWith("video/"))
                || ".mp4".equals(ext) || ".webm".equals(ext)) return BG_VIDEO;
        if ((mime != null && mime.toLowerCase(Locale.US).contains("gif")) || ".gif".equals(ext)) return BG_GIF;
        return BG_IMAGE;
    }
}
