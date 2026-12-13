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
                if (parts.length == 4 && stamp.equals(parts[0])) {
                    boolean allPresent = true;
                    for (int i = 1; i < parts.length; i++) {
                        File slot = new File(cacheDir, parts[i]);
                        if (!parts[i].matches("[0-9a-f]{64}") || !slot.isFile() || slot.length() == 0) {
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
        if (stamp != null && sIdx != null && sCore != null && sEnv != null) {
            try {
                if (!cacheDir.isDirectory()) cacheDir.mkdirs();
                String val = stamp + "|" + sIdx + "|" + sCore + "|" + sEnv;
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
    public static synchronized boolean ensure(android.content.Context ctx) {
        if (ctx == null || ctx.getFilesDir() == null) return false;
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
        // 整棵暂存，解包失败可原样退回；若解包后进程退出，下次从同一路径继续恢复。
        File pending = new File(files, "rootfs.recovering");
        File tmp = new File(files, "tmp");
        if (legacyReady) return finishDeployment(ctx, legacy, pending, tmp);
        if (!tmp.isDirectory() && !tmp.mkdirs()) return false;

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
            if (legacy.exists() && (pending.exists() || !legacy.renameTo(pending))) return false;
            com.whaleonebot.ManagedEnvironment.prepare(files, out, sha);
            android.util.Log.i("WhaleEnv", "内置环境包已铺成 rootfs，sha256=" + sha);
            seedFileToCache(files, out, sha);
            return QqClientInstaller.usable(legacy) && finishDeployment(ctx, legacy, pending, tmp);
        } catch (Throwable e) {
            if (!legacy.exists() && pending.exists() && !pending.renameTo(legacy)) {
                android.util.Log.w("WhaleEnv", "旧环境仍保留在 rootfs.recovering");
            }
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
    private static boolean finishDeployment(android.content.Context ctx, File rootfs, File pending, File tmp) {
        // 兼容旧版分散暂存；已有内容优先，绝不递归清空目标。
        String[][] paths = {{"opt/QQ", "qq-client-keep"}, {"opt/whale/qq-state", "qq-state-keep"},
                {"opt/whale/device", "whale-device-keep"}, {"agent/data", "agent-data-keep"},
                {"input/agent-app/data", null}, {"input/agent-app/config.json", null},
                {"opt/whale/instance-data", null}, {"opt/whale/bindings", null},
                {"opt/whale/gateway-config.json", null}, {"agent/home", null}};
        for (String[] pair : paths) {
            File dest = new File(rootfs, pair[0]);
            if (!restoreIfPresent(new File(pending, pair[0]), dest)) return false;
            if (pair[1] != null && !restoreIfPresent(new File(tmp, pair[1]), dest)) return false;
        }
        if (pending.exists() && !pending.renameTo(new File(rootfs.getParentFile(),
                "rootfs.broken-" + System.currentTimeMillis()))) return false;
        String result = syncBundledAgentAppIfNewer(ctx, rootfs, "");
        return result.startsWith("synced(") || result.startsWith("up-to-date(");
    }

    /**
     * [layer: shell-android] 受控增量升级内置运行端（根治 v1.2.45 → v1.3.x 升级后继续跑旧 1.2.43 核心的问题）：
     * - 当 rootfs 缺运行端源码 OR APK 版本印记（apkStamp）更新时，从 APK 内置 {@code bundled/core.zip}
     *   同步更新 {@code rootfs/input/agent-app/} 下的程序源码；
     * - 严格遵守 P13 禁改区：绝不覆盖/触碰 {@code data/}、{@code config.json}、{@code node_modules/} 与用户记忆库。
     */
    public static synchronized String syncBundledAgentAppIfNewer(android.content.Context ctx, File rootfs, String apkStamp) {
        if (ctx == null || rootfs == null || !rootfs.isDirectory()) return "skip(invalid-dir)";
        File agentRoot = new File(rootfs, "input/agent-app");
        if (java.nio.file.Files.isSymbolicLink(agentRoot.toPath()) || java.nio.file.Files.isSymbolicLink(agentRoot.getParentFile().toPath())) return "failed(linked-app)";
        File stampFile = new File(agentRoot, ".whale-bundled-stamp");
        File incomplete = new File(agentRoot, ".whale-bundled-incomplete");
        String wantStamp = apkStamp == null ? "" : apkStamp.trim();
        String prevStamp = "";
        try {
            if (stampFile.isFile()) {
                prevStamp = new String(java.nio.file.Files.readAllBytes(stampFile.toPath()), java.nio.charset.StandardCharsets.UTF_8).trim();
            }
        } catch (Throwable ignored) {}
        boolean missingCode = incomplete.exists() || !codeReady(agentRoot);
        boolean stampChanged = !wantStamp.isEmpty() && !wantStamp.equals(prevStamp);
        if (!missingCode && !stampChanged) return ensureDependencies(rootfs, agentRoot)
                ? "up-to-date(stamp=" + prevStamp + ")" : "failed(missing-dependencies)";

        android.util.Log.i("WhaleEnv", "syncBundledAgentApp: missing=" + missingCode + " stampChanged=" + stampChanged
                + " prev=" + prevStamp + " want=" + wantStamp + " -> " + agentRoot.getAbsolutePath());
        int extracted = 0;
        try (java.util.zip.ZipInputStream zin = new java.util.zip.ZipInputStream(
                new java.io.BufferedInputStream(runtimeArchive(ctx)))) {
            if (!agentRoot.isDirectory() && !agentRoot.mkdirs()) return "skip(mkdir-failed)";
            String baseCanonical = agentRoot.getCanonicalPath();
            // 入口先于其余源码落盘时进程可能退出；下次必须继续补齐，不能只看入口。
            if (!incomplete.createNewFile() && !incomplete.isFile()) return "failed(incomplete-marker)";
            java.util.zip.ZipEntry entry;
            java.util.Set<String> required = new java.util.HashSet<>(java.util.Arrays.asList(ENTRY_POINTS));
            byte[] buf = new byte[65536];
            while ((entry = zin.getNextEntry()) != null) {
                String name = entry.getName();
                if (name == null || name.isEmpty() || name.contains("..")) continue;
                name = name.replace('\\', '/');
                if (name.startsWith("./") || name.contains("/./") || name.contains("//")) continue;
                // pack-core.mjs 打出的 bot-core-*.zip 载荷前缀为 payload/（兼容历史 agent-app/）
                if (name.startsWith("payload/")) name = name.substring("payload/".length());
                else if (name.startsWith("agent-app/")) name = name.substring("agent-app/".length());
                if (name.isEmpty() || name.startsWith("/") || name.startsWith(".whale-bundled-") || name.equals("manifest.json") || name.equals(".bot-module.json")) continue;
                // P13 禁改区保护：绝不写入/覆盖核心运行期数据目录、用户配置与依赖目录
                if (name.equals("data") || name.startsWith("data/") || name.endsWith("/config.json") || name.equals("config.json")
                        || name.equals("node_modules") || name.startsWith("node_modules/")) continue;
                File dest = new File(agentRoot, name);
                if (!dest.getCanonicalPath().equals(new File(baseCanonical, name).getPath())) continue;
                if (entry.isDirectory()) {
                    if (!dest.isDirectory()) dest.mkdirs();
                } else {
                    boolean entryPoint = required.remove(name);
                    if (!stampChanged && dest.isFile() && dest.length() > 0) continue;
                    File parent = dest.getParentFile();
                    if (parent != null && !parent.isDirectory()) parent.mkdirs();
                    File tmp = File.createTempFile("upd-", ".tmp", parent);
                    try {
                        try (java.io.FileOutputStream fos = new java.io.FileOutputStream(tmp)) {
                            int n;
                            while ((n = zin.read(buf)) > 0) fos.write(buf, 0, n);
                        }
                        if (entryPoint && tmp.length() == 0) return "failed(empty-entry)";
                        java.nio.file.Files.move(tmp.toPath(), dest.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING,
                                java.nio.file.StandardCopyOption.ATOMIC_MOVE);
                    } finally {
                        tmp.delete();
                    }
                    extracted++;
                }
            }
            if (!required.isEmpty() || !codeReady(agentRoot)) return "failed(incomplete-core)";
            if (!ensureDependencies(rootfs, agentRoot)) return "failed(missing-dependencies)";
            if (!wantStamp.isEmpty()) {
                java.nio.file.Files.write(stampFile.toPath(), (wantStamp + "\n").getBytes(java.nio.charset.StandardCharsets.UTF_8),
                        java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.TRUNCATE_EXISTING,
                        java.nio.file.LinkOption.NOFOLLOW_LINKS);
            }
            if (!incomplete.delete()) return "failed(incomplete-marker)";
            return "synced(" + extracted + " files, prev=" + (prevStamp.isEmpty() ? "none" : prevStamp) + " -> " + wantStamp + ")";
        } catch (Throwable e) {
            android.util.Log.w("WhaleEnv", "syncBundledAgentApp: 从 bundled/core.zip 同步运行端失败", e);
            return "failed(" + e.getMessage() + ")";
        }
    }

    private static java.io.InputStream runtimeArchive(android.content.Context ctx) throws java.io.IOException {
        try { return ctx.getAssets().open("bundled/standalone.zip"); }
        catch (java.io.FileNotFoundException absent) { return ctx.getAssets().open("bundled/core.zip"); }
    }

    private static final String[] ENTRY_POINTS = {"src/binding-supervisor.mjs", "src/server.js", "package.json"};

    private static boolean codeReady(File app) {
        for (String name : ENTRY_POINTS) {
            File f = new File(app, name);
            if (!f.isFile() || f.length() == 0) return false;
        }
        return true;
    }

    // 与 container-bot.mjs 的 AGENT_NM_REQUIRED 保持一致。
    private static boolean dependenciesReady(File modules) {
        for (String dep : new String[]{"ws", "jce", "silk-wasm", "undici", "node-html-parser"}) {
            if (!new File(modules, dep).isDirectory()) return false;
        }
        return true;
    }

    private static boolean ensureDependencies(File rootfs, File app) {
        File modules = new File(app, "node_modules");
        if (dependenciesReady(modules)) return true;
        if (!dependenciesReady(new File(rootfs, "opt/whale/node_modules"))) return false;
        try {
            if (modules.exists() && !java.nio.file.Files.isSymbolicLink(modules.toPath())) {
                String[] children = modules.list();
                if (children == null || children.length != 0) return false;
            }
            java.nio.file.Files.deleteIfExists(modules.toPath());
            android.system.Os.symlink("../../opt/whale/node_modules", modules.getAbsolutePath());
            return dependenciesReady(modules);
        } catch (Exception e) {
            android.util.Log.w("WhaleEnv", "运行端依赖链接失败", e);
            return false;
        }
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
            return seedFileToCache(files, stage, sha) ? sha : null;
        } catch (Throwable e) {
            android.util.Log.w("WhaleEnv", "预埋内置资产到缓存跳过: " + assetPath, e);
            return null;
        } finally {
            stage.delete();
        }
    }

    private static boolean seedFileToCache(File files, File src, String sha) {
        if (src == null || !src.isFile() || src.length() == 0 || sha == null || sha.length() != 64) return false;
        File cacheDir = new File(files, "core-release-cache");
        if (!cacheDir.isDirectory() && !cacheDir.mkdirs()) return false;
        File slot = new File(cacheDir, sha);
        if (slot.isFile() && slot.length() == src.length()) return true;
        File tmpSlot = new File(cacheDir, sha + ".part");
        try (java.io.FileInputStream in = new java.io.FileInputStream(src);
             java.io.FileOutputStream out = new java.io.FileOutputStream(tmpSlot)) {
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        } catch (Throwable e) {
            tmpSlot.delete();
            return false;
        }
        try {
            java.nio.file.Files.move(tmpSlot.toPath(), slot.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING,
                    java.nio.file.StandardCopyOption.ATOMIC_MOVE);
            return true;
        } catch (java.io.IOException e) {
            tmpSlot.delete();
            return false;
        }
    }

    private static boolean restoreIfPresent(File keep, File dest) {
        if (!keep.exists()) return true;
        if (java.nio.file.Files.isSymbolicLink(keep.toPath()) || java.nio.file.Files.isSymbolicLink(dest.toPath())) return false;
        if (dest.exists()) {
            String[] children = dest.list();
            if (children == null || children.length != 0) {
                android.util.Log.w("WhaleEnv", "目标已有数据，保留两份: " + keep.getName());
                return true;
            }
            if (!keep.isDirectory() || !dest.delete()) return false;
        }
        File parent = dest.getParentFile();
        return (parent.isDirectory() || parent.mkdirs()) && keep.renameTo(dest);
    }
}
