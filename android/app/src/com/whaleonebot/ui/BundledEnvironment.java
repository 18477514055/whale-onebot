package com.whaleonebot.ui;

import java.io.File;

/**
 * APK 里自带的那一份运行环境（{@code assets/bundled/environment.bin}）→ {@code files/rootfs}。
 *
 * <p>★ 2026-11-24 为什么要有它：「新装的包上面没有 rootfs」是用户反复卡住的那一步
 * （装 QQ 报「找不到可用的运行环境」、启容器没反应）。环境包已经打进 APK 了，
 * 就不该再要求用户先去下载一次。凡是要用到容器的入口（启动容器 / 安装 QQ）先调这里，
 * 已就绪则一个字节都不动。
 *
 * <p>资产用中性名 {@code environment.bin}：aapt 会「理解」{@code .tar.gz} 后缀并把内容解压，
 * 那样交给 {@code ManagedEnvironment.prepare} 的就不是原始 gzip 字节（实测报 Not in GZIP format）。
 * 而 prepare 内部自己套 GZIPInputStream ⇒ 这里必须原样拷字节，算的 sha256 就是它要校验的那份。
 */
public final class BundledEnvironment {

    private BundledEnvironment() {}

    /**
     * 将 APK 内置三件离线资产（release-index.json / core.zip / environment.bin）预埋进 core-release-cache。
     * 按 APK 安装版本+时间戳做轻量幂等标记，首次预埋后再次调用 <1ms 直接返回，确保首装 100% 离线可用。
     */
    public static synchronized void seedBundledCache(android.content.Context ctx) {
        if (ctx == null) return;
        File files = ctx.getFilesDir();
        File cacheDir = new File(files, "core-release-cache");
        String stamp = apkStamp(ctx);
        File marker = new File(cacheDir, ".bundled-seeded");
        if (stamp != null && marker.isFile()) {
            try {
                String saved = new String(java.nio.file.Files.readAllBytes(marker.toPath()), java.nio.charset.StandardCharsets.UTF_8).trim();
                String[] parts = saved.split("\\|");
                if (parts.length >= 2 && stamp.equals(parts[0])) {
                    boolean allPresent = true;
                    for (int i = 1; i < parts.length; i++) {
                        if (!parts[i].isEmpty() && !new File(cacheDir, parts[i]).isFile()) {
                            allPresent = false;
                            break;
                        }
                    }
                    if (allPresent) return;
                }
            } catch (Throwable ignored) {}
        }
        String sIdx = seedAssetToCache(ctx, files, "bundled/release-index.json");
        String sCore = seedAssetToCache(ctx, files, "bundled/core.zip");
        String sEnv = seedAssetToCache(ctx, files, "bundled/environment.bin");
        if (stamp != null && (sIdx != null || sCore != null || sEnv != null)) {
            try {
                if (!cacheDir.isDirectory()) cacheDir.mkdirs();
                String val = stamp + "|" + (sIdx == null ? "" : sIdx) + "|" + (sCore == null ? "" : sCore) + "|" + (sEnv == null ? "" : sEnv);
                java.nio.file.Files.write(marker.toPath(), val.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            } catch (Throwable ignored) {}
        }
    }

    private static String apkStamp(android.content.Context ctx) {
        try {
            android.content.pm.PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return pi.versionCode + ":" + pi.lastUpdateTime;
        } catch (Throwable ignored) {
            return null;
        }
    }

    /** 主线程调用会被 IO 卡住 —— 调用方自己放到后台线程。 */
    public static boolean ensure(android.content.Context ctx) {
        File files = ctx.getFilesDir();
        // 进门先将内置 release-index.json / core.zip / environment.bin 全部预埋进离线缓存，确保首装零联网
        seedBundledCache(ctx);

        // ★ 2026-11-25 主力机事故：这里原先用 QqClientInstaller.resolveRootfs(files) 判断「已就绪」，
        //   而那个方法会扫 files/core-environments/*/rootfs。于是「装过核心」的机器会出现
        //   「ensure 说环境就绪（返回 true）、ContainerService 却按 files/rootfs 起容器」⇒
        //   proot 报 `/bin/bash not found (root = files/rootfs)`、LOGIN exit rc=1，
        //   用户看到的就是「点启动容器什么都不发生」。判据必须与容器实际使用的路径一致：只认 files/rootfs。
        File legacy = new File(files, "rootfs");
        boolean legacyReady = QqClientInstaller.usable(legacy);
        android.util.Log.i("WhaleEnv", "ensure: 容器用的 rootfs=" + legacy.getAbsolutePath() + " 可用=" + legacyReady);
        if (legacyReady) {
            ensureBundledAgentApp(ctx, legacy);
            return true;
        }

        // [layer: shell-android] 外壳层环境准备：先确保 tmp 目录就绪，再处理旧 rootfs 的暂存与重铺。
        // 换环境会整棵替换 files/rootfs，因此必须先把持久的 opt/QQ 提到 tmp 暂存，防止被更新覆盖（P13）。
        File tmp = new File(files, "tmp");
        if (!tmp.isDirectory() && !tmp.mkdirs()) return false;
        File qqKeep = new File(tmp, "qq-client-keep");
        File qqStateKeep = new File(tmp, "qq-state-keep");
        File deviceKeep = new File(tmp, "whale-device-keep");
        File agentDataKeep = new File(tmp, "agent-data-keep");
        if (legacy.exists()) {
            // ★ 换环境前瞬时暂存 opt/QQ + 登录态 qq-state + 设备身份 device + agent/data，防止重铺环境丢失登录态与核心数据（P13）
            File oldQQ = new File(legacy, "opt/QQ");
            if (new File(oldQQ, "resources/app/wrapper.node").isFile()) {
                if (new File(qqKeep, "resources/app/wrapper.node").isFile()) {
                    android.util.Log.i("WhaleEnv", "ensure: 沿用上次已暂存的完整 QQ 客户端");
                } else {
                    if (qqKeep.exists()) deleteTree(qqKeep);
                    if (oldQQ.renameTo(qqKeep)) {
                        android.util.Log.i("WhaleEnv", "ensure: 旧环境里的 QQ 客户端已暂存（铺完再放回，不用重装）");
                    } else {
                        android.util.Log.w("WhaleEnv", "ensure: 旧 QQ 客户端暂存失败，铺完需要重新装 QQ");
                    }
                }
            }
            stashDirIfPresent(new File(legacy, "opt/whale/qq-state"), qqStateKeep, "qq-state");
            stashDirIfPresent(new File(legacy, "opt/whale/device"), deviceKeep, "device");
            stashDirIfPresent(new File(legacy, "agent/data"), agentDataKeep, "agent/data");
            File aside = new File(files, "rootfs.broken-" + System.currentTimeMillis());
            if (legacy.renameTo(aside)) {
                android.util.Log.w("WhaleEnv", "ensure: 现有 rootfs 不可用，已挪到 " + aside.getName() + " 再重新铺");
            } else {
                android.util.Log.w("WhaleEnv", "ensure: 现有 rootfs 不可用且挪不动，放弃自动铺设");
                return false;
            }
        }

        File out = new File(tmp, "environment.tar.gz");

        android.util.Log.i("WhaleEnv", "ensure: 开始拷贝内置环境包 → " + out.getAbsolutePath());
        String sha;
        try (java.io.InputStream in = ctx.getAssets().open("bundled/environment.bin");
             java.io.FileOutputStream os = new java.io.FileOutputStream(out)) {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) {
                os.write(buf, 0, n);
                md.update(buf, 0, n);
            }
            StringBuilder hex = new StringBuilder();
            for (byte b : md.digest()) hex.append(String.format(java.util.Locale.ROOT, "%02x", b & 255));
            sha = hex.toString();
        } catch (Throwable e) {
            android.util.Log.w("WhaleEnv", "读内置环境包失败（不影响后续手动下载）", e);
            out.delete();
            return false;
        }

        try {
            com.whaleonebot.ManagedEnvironment.prepare(files, out, sha);
            android.util.Log.i("WhaleEnv", "内置环境包已铺成 rootfs，sha256=" + sha);
            seedFileToCache(files, out, sha);
            // 新环境就位：把暂存的 QQ 客户端放回容器根（同分区 rename，瞬时，不复制 1.2 GB）
            if (new File(qqKeep, "resources/app/wrapper.node").isFile()) {
                File opt = new File(legacy, "opt");
                File destQQ = new File(opt, "QQ");
                if (!opt.isDirectory() && !opt.mkdirs()) {
                    android.util.Log.w("WhaleEnv", "ensure: 建不出新环境的 /opt，QQ 客户端需要重新装");
                } else {
                    // 若新环境自带空占位 /opt/QQ（无 wrapper.node），先清掉再放回，避免 renameTo 失败
                    if (destQQ.exists() && !new File(destQQ, "resources/app/wrapper.node").isFile()) {
                        deleteTree(destQQ);
                    }
                    if (!destQQ.exists() && qqKeep.renameTo(destQQ)
                            && new File(destQQ, "resources/app/wrapper.node").isFile()) {
                        android.util.Log.i("WhaleEnv", "ensure: QQ 客户端已放回新环境（这次不用重新下载/重装）");
                    } else {
                        android.util.Log.w("WhaleEnv", "ensure: QQ 客户端放回失败，需要重新装 QQ");
                    }
                }
            }
            restoreDirIfPresent(qqStateKeep, new File(legacy, "opt/whale/qq-state"), "qq-state");
            restoreDirIfPresent(deviceKeep, new File(legacy, "opt/whale/device"), "device");
            restoreDirIfPresent(agentDataKeep, new File(legacy, "agent/data"), "agent/data");
            ensureBundledAgentApp(ctx, legacy);
            return QqClientInstaller.usable(legacy);
        } catch (Throwable e) {
            android.util.Log.w("WhaleEnv", "内置环境包铺开失败（可改用手动下载环境包）", e);
            return false;
        } finally {
            out.delete();
        }
    }

    /**
     * [layer: shell-android] 外壳层环境准备（修第 200 轮主力机事故）：
     * APK 内置 environment.bin 只含 bash/node（不含核心运行端），新机铺完环境后容器里缺少
     * {@code /input/agent-app/src/binding-supervisor.mjs}，导致启动页报「缺少支持多绑定的内置运行端」。
     * 这里在 rootfs 就绪后，若缺运行端代码则从 APK 内置 {@code bundled/core.zip} 释放源码，
     * 绝不覆盖已有文件及核心运行期数据目录（data/ / config.json，遵守 P13）。
     */
    private static void ensureBundledAgentApp(android.content.Context ctx, File rootfs) {
        syncBundledAgentAppIfNewer(ctx, rootfs, "");
    }

    /**
     * [layer: shell-android] 受控增量升级内置运行端（根治 v1.2.45 → v1.3.x 升级后继续跑旧 1.2.43 核心的问题）：
     * - 当 rootfs 缺运行端源码 OR APK 版本印记（apkStamp）更新时，从 APK 内置 {@code bundled/core.zip}
     *   同步更新 {@code rootfs/input/agent-app/} 下的程序源码；
     * - 严格遵守 P13 禁改区：绝不覆盖/触碰 {@code data/}、{@code config.json}、{@code node_modules/} 与用户记忆库。
     */
    public static String syncBundledAgentAppIfNewer(android.content.Context ctx, File rootfs, String apkStamp) {
        if (ctx == null || rootfs == null || !rootfs.isDirectory()) return "skip(invalid-dir)";
        File agentRoot = new File(rootfs, "input/agent-app");
        File supervisor = new File(agentRoot, "src/binding-supervisor.mjs");
        File stampFile = new File(agentRoot, ".whale-bundled-stamp");
        String wantStamp = apkStamp == null ? "" : apkStamp.trim();
        String prevStamp = "";
        try {
            if (stampFile.isFile()) {
                prevStamp = new String(java.nio.file.Files.readAllBytes(stampFile.toPath()), java.nio.charset.StandardCharsets.UTF_8).trim();
            }
        } catch (Throwable ignored) {}
        boolean missingCode = !(supervisor.isFile() && supervisor.length() > 0);
        boolean stampChanged = !wantStamp.isEmpty() && !wantStamp.equals(prevStamp);
        if (!missingCode && !stampChanged) return "up-to-date(stamp=" + prevStamp + ")";

        android.util.Log.i("WhaleEnv", "syncBundledAgentApp: missing=" + missingCode + " stampChanged=" + stampChanged
                + " prev=" + prevStamp + " want=" + wantStamp + " -> " + agentRoot.getAbsolutePath());
        int extracted = 0;
        try (java.util.zip.ZipInputStream zin = new java.util.zip.ZipInputStream(
                new java.io.BufferedInputStream(ctx.getAssets().open("bundled/core.zip")))) {
            String baseCanonical = agentRoot.getCanonicalPath();
            if (!agentRoot.isDirectory() && !agentRoot.mkdirs()) return "skip(mkdir-failed)";
            java.util.zip.ZipEntry entry;
            byte[] buf = new byte[65536];
            while ((entry = zin.getNextEntry()) != null) {
                String name = entry.getName();
                if (name == null || name.isEmpty() || name.contains("..")) continue;
                name = name.replace('\\', '/');
                // pack-core.mjs 打出的 bot-core-*.zip 载荷前缀为 payload/（兼容历史 agent-app/）
                if (name.startsWith("payload/")) name = name.substring("payload/".length());
                else if (name.startsWith("agent-app/")) name = name.substring("agent-app/".length());
                if (name.isEmpty() || name.startsWith("/") || name.equals("manifest.json") || name.equals(".bot-module.json")) continue;
                // P13 禁改区保护：绝不写入/覆盖核心运行期数据目录、用户配置与依赖目录
                if (name.equals("data") || name.startsWith("data/") || name.endsWith("/config.json") || name.equals("config.json")
                        || name.equals("node_modules") || name.startsWith("node_modules/")) continue;
                File dest = new File(agentRoot, name);
                if (!dest.getCanonicalPath().startsWith(baseCanonical + File.separator)) continue;
                if (entry.isDirectory()) {
                    if (!dest.isDirectory()) dest.mkdirs();
                } else {
                    if (!stampChanged && dest.isFile() && dest.length() > 0) continue;
                    File parent = dest.getParentFile();
                    if (parent != null && !parent.isDirectory()) parent.mkdirs();
                    File tmp = new File(parent, dest.getName() + ".upd.tmp");
                    try (java.io.FileOutputStream fos = new java.io.FileOutputStream(tmp)) {
                        int n;
                        while ((n = zin.read(buf)) > 0) fos.write(buf, 0, n);
                    }
                    if (!tmp.renameTo(dest)) {
                        try (java.io.FileOutputStream fos = new java.io.FileOutputStream(dest);
                             java.io.FileInputStream fis = new java.io.FileInputStream(tmp)) {
                            int n;
                            while ((n = fis.read(buf)) > 0) fos.write(buf, 0, n);
                        }
                        tmp.delete();
                    }
                    extracted++;
                }
            }
            if (!wantStamp.isEmpty() && extracted > 0) {
                try {
                    java.nio.file.Files.write(stampFile.toPath(), (wantStamp + "\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));
                } catch (Throwable ignored) {}
            }
            android.util.Log.i("WhaleEnv", "syncBundledAgentApp: 完成，文件数=" + extracted + " supervisor=" + supervisor.isFile());
            // 同步以相对路径补齐 /input/agent-app/node_modules -> ../../opt/whale/node_modules，
            // 避免新机首装/升级解压完 bundled/core.zip 后运行端因缺 ws 依赖立即 exit 1。
            File optNm = new File(rootfs, "opt/whale/node_modules");
            File agentNm = new File(agentRoot, "node_modules");
            if (optNm.isDirectory() && !new File(agentNm, "ws").exists()) {
                boolean isRealDir = false;
                try {
                    if (!java.nio.file.Files.isSymbolicLink(agentNm.toPath()) && agentNm.isDirectory()) {
                        String[] kids = agentNm.list();
                        isRealDir = kids != null && kids.length > 0;
                    }
                } catch (Throwable ignored) {}
                if (!isRealDir) {
                    try { java.nio.file.Files.deleteIfExists(agentNm.toPath()); } catch (Throwable ignored) {}
                    try {
                        android.system.Os.symlink("../../opt/whale/node_modules", agentNm.getAbsolutePath());
                    } catch (Throwable linkErr) {
                        android.util.Log.w("WhaleEnv", "syncBundledAgentApp: 建 /input/agent-app/node_modules 相对软链失败", linkErr);
                    }
                }
            }
            return "synced(" + extracted + " files, prev=" + (prevStamp.isEmpty() ? "none" : prevStamp) + " -> " + wantStamp + ")";
        } catch (Throwable e) {
            android.util.Log.w("WhaleEnv", "syncBundledAgentApp: 从 bundled/core.zip 同步运行端失败", e);
            return "failed(" + e.getMessage() + ")";
        }
    }

    /** 递归清理非空残留目录（Java File.delete 对非空目录会静默返回 false）。 */
    private static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) {
            for (File k : kids) deleteTree(k);
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    /** 将 APK 内置资产按内容哈希（SHA-256）预埋进 core-release-cache，命中时免下载。 */
    private static String seedAssetToCache(android.content.Context ctx, File files, String assetPath) {
        File tmp = new File(files, "tmp");
        if (!tmp.isDirectory() && !tmp.mkdirs()) return null;
        File stage = new File(tmp, "seed-" + Math.abs(assetPath.hashCode()) + ".tmp");
        try (java.io.InputStream in = ctx.getAssets().open(assetPath);
             java.io.FileOutputStream os = new java.io.FileOutputStream(stage)) {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) {
                os.write(buf, 0, n);
                md.update(buf, 0, n);
            }
            StringBuilder hex = new StringBuilder();
            for (byte b : md.digest()) hex.append(String.format(java.util.Locale.ROOT, "%02x", b & 255));
            String sha = hex.toString();
            seedFileToCache(files, stage, sha);
            return sha;
        } catch (Throwable e) {
            android.util.Log.w("WhaleEnv", "预埋内置资产到缓存跳过: " + assetPath, e);
            return null;
        } finally {
            stage.delete();
        }
    }

    private static void seedFileToCache(File files, File src, String sha) {
        if (src == null || !src.isFile() || sha == null || sha.length() != 64) return;
        File cacheDir = new File(files, "core-release-cache");
        if (!cacheDir.isDirectory() && !cacheDir.mkdirs()) return;
        File slot = new File(cacheDir, sha);
        if (slot.isFile() && slot.length() == src.length()) return;
        File tmpSlot = new File(cacheDir, sha + ".part");
        try (java.io.FileInputStream in = new java.io.FileInputStream(src);
             java.io.FileOutputStream out = new java.io.FileOutputStream(tmpSlot)) {
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            if (!tmpSlot.renameTo(slot)) tmpSlot.delete();
            else android.util.Log.i("WhaleEnv", "已预埋内置资产至离线缓存: " + sha.substring(0, 12));
        } catch (Throwable e) {
            tmpSlot.delete();
        }
    }

    /** 换环境前瞬时暂存持久状态目录（同一分区 rename，不拷贝大文件），避免重铺丢失登录态/设备身份/核心数据。 */
    private static void stashDirIfPresent(File src, File keep, String label) {
        if (src == null || !src.isDirectory()) return;
        if (keep.isDirectory()) {
            android.util.Log.i("WhaleEnv", "ensure: 沿用上次已暂存的 " + label);
            return;
        }
        if (keep.exists()) deleteTree(keep);
        if (src.renameTo(keep)) {
            android.util.Log.i("WhaleEnv", "ensure: 已暂存旧环境里的 " + label);
        } else {
            android.util.Log.w("WhaleEnv", "ensure: 暂存 " + label + " 失败");
        }
    }

    /** 新环境铺完后将暂存目录放回原位；若新环境自带空占位目录则先清理再放回。 */
    private static void restoreDirIfPresent(File keep, File dest, String label) {
        if (keep == null || !keep.isDirectory()) return;
        File parent = dest.getParentFile();
        if (parent != null && !parent.isDirectory()) parent.mkdirs();
        if (dest.exists()) deleteTree(dest);
        if (keep.renameTo(dest)) {
            android.util.Log.i("WhaleEnv", "ensure: 已将 " + label + " 恢复到新环境");
        } else {
            android.util.Log.w("WhaleEnv", "ensure: 恢复 " + label + " 失败（仍保留在 tmp/" + keep.getName() + "）");
        }
    }
}
