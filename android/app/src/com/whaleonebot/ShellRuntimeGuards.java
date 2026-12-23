package com.whaleonebot;

import java.io.File;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Android 壳层底层稳健性护栏（P0-2 & P1）：
 * <ul>
 *   <li>基于内核 {@link FileChannel#tryLock()}（flock/fcntl）的跨进程单实例锁；</li>
 *   <li>带 SHA-256 变更守卫的动态 {@code /etc/resolv.conf} 同步（IPv4 优先 + 公共 DNS 兜底）；</li>
 *   <li>PRoot seccomp 异常自动降级识别与标记文件管理。</li>
 * </ul>
 * <p>纯 JDK 实现，零 Android Framework 依赖，便于在 JVM 侧直接执行全量单元测试。
 */
public final class ShellRuntimeGuards {
    public static final String PROOT_SECCOMP_FALLBACK_FLAG = "tmp/proot-no-seccomp.flag";
    private static final String RESOLV_HEADER = "# Managed by Whale OneBot dynamic DNS sync\n";

    private ShellRuntimeGuards() {}

    /** 持有内核文件锁的轻量句柄；进程异常退出时由 Linux 内核自动回收，绝不遗留脏锁。 */
    public static final class InstanceLock implements AutoCloseable {
        private final RandomAccessFile raf;
        private final FileChannel channel;
        private final FileLock lock;
        private final File file;

        InstanceLock(File file, RandomAccessFile raf, FileChannel channel, FileLock lock) {
            this.file = file;
            this.raf = raf;
            this.channel = channel;
            this.lock = lock;
        }

        public File getFile() { return file; }
        public boolean isHeld() { return lock != null && lock.isValid(); }

        @Override
        public void close() {
            try { if (lock != null && lock.isValid()) lock.release(); } catch (Throwable ignored) {}
            try { if (channel != null && channel.isOpen()) channel.close(); } catch (Throwable ignored) {}
            try { if (raf != null) raf.close(); } catch (Throwable ignored) {}
        }
    }

    /**
     * 非阻塞尝试获取内核排他文件锁。
     *
     * @return 成功时返回持锁句柄；若已被其他活跃进程持有则返回 {@code null}。
     */
    public static InstanceLock tryAcquireInstanceLock(File lockFile, String ownerTag) {
        if (lockFile == null) return null;
        RandomAccessFile raf = null;
        FileChannel ch = null;
        try {
            File parent = lockFile.getParentFile();
            if (parent != null && !parent.isDirectory()) parent.mkdirs();
            raf = new RandomAccessFile(lockFile, "rw");
            ch = raf.getChannel();
            FileLock lock = ch.tryLock();
            if (lock == null) {
                try { ch.close(); } catch (Throwable ignored) {}
                try { raf.close(); } catch (Throwable ignored) {}
                return null;
            }
            String payload = "owner=" + (ownerTag == null ? "whale" : ownerTag)
                    + "\nts=" + System.currentTimeMillis() + "\n";
            ch.truncate(0);
            ch.position(0);
            ch.write(ByteBuffer.wrap(payload.getBytes(StandardCharsets.UTF_8)));
            ch.force(false);
            return new InstanceLock(lockFile, raf, ch, lock);
        } catch (Throwable ignored) {
            try { if (ch != null) ch.close(); } catch (Throwable ignored2) {}
            try { if (raf != null) raf.close(); } catch (Throwable ignored2) {}
            return null;
        }
    }

    /**
     * 按「有效 IPv4 优先 → 公共 IPv4 兜底（223.5.5.5 / 119.29.29.29）」生成标准 resolv.conf 内容。
     * 过滤掉不安全字符与纯 IPv6 地址（与 WHALE_MSF_IPV4_ONLY=1 保持一致，避免 PPPoE IPv6 MTU 黑洞）。
     */
    public static String buildResolvConfContent(List<String> dnsServers) {
        Set<String> ordered = new LinkedHashSet<>();
        if (dnsServers != null) {
            for (String raw : dnsServers) {
                if (raw == null) continue;
                String ip = raw.trim();
                // 去除 InetAddress 可能附带的 scope id（如 %wlan0）
                int pct = ip.indexOf('%');
                if (pct >= 0) ip = ip.substring(0, pct);
                if (isValidIpv4(ip) && !ip.startsWith("127.") && !"0.0.0.0".equals(ip)) {
                    ordered.add(ip);
                }
            }
        }
        // 至少保留阿里云 / 腾讯公共 IPv4 DNS 作为可靠兜底，确保总有可用解析器
        ordered.add("223.5.5.5");
        ordered.add("119.29.29.29");
        StringBuilder sb = new StringBuilder(RESOLV_HEADER);
        int count = 0;
        for (String ip : ordered) {
            if (count >= 4) break;
            sb.append("nameserver ").append(ip).append('\n');
            count++;
        }
        sb.append("options timeout:2 attempts:2\n");
        return sb.toString();
    }

    /**
     * 仅在内容 SHA-256 确实变化时原子更新目标 {@code /etc/resolv.conf}，避免无意义写盘。
     *
     * @return {@code true} 表示文件已更新；{@code false} 表示内容未变化（跳过写入）。
     */
    public static boolean syncResolvConfIfChanged(File resolvFile, List<String> dnsServers) throws Exception {
        if (resolvFile == null) return false;
        String nextContent = buildResolvConfContent(dnsServers);
        byte[] nextBytes = nextContent.getBytes(StandardCharsets.UTF_8);
        String nextHash = sha256Hex(nextBytes);
        if (resolvFile.isFile()) {
            byte[] prevBytes = java.nio.file.Files.readAllBytes(resolvFile.toPath());
            if (nextHash.equals(sha256Hex(prevBytes))) {
                return false;
            }
        }
        File parent = resolvFile.getParentFile();
        if (parent != null && !parent.isDirectory()) parent.mkdirs();
        File tmp = new File(parent, resolvFile.getName() + ".tmp." + System.nanoTime());
        java.nio.file.Files.write(tmp.toPath(), nextBytes);
        try { tmp.setReadable(true, false); } catch (Throwable ignored) {}
        try {
            java.nio.file.Files.move(tmp.toPath(), resolvFile.toPath(),
                    java.nio.file.StandardCopyOption.REPLACE_EXISTING,
                    java.nio.file.StandardCopyOption.ATOMIC_MOVE);
        } catch (Throwable ignored) {
            java.nio.file.Files.move(tmp.toPath(), resolvFile.toPath(),
                    java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        }
        try { resolvFile.setReadable(true, false); } catch (Throwable ignored) {}
        return true;
    }

    /** 判定当前设备是否因旧内核兼容性已落盘了 PRoot seccomp 降级标记。 */
    public static boolean isSeccompFallbackEnabled(File filesDir) {
        if (filesDir == null) return false;
        return new File(filesDir, PROOT_SECCOMP_FALLBACK_FLAG).isFile();
    }

    /** 标记某行容器启动输出是否提示 PRoot seccomp 致命不兼容（供老内核自动降级兜底）。 */
    public static boolean looksLikeSeccompFatalLine(String line) {
        if (line == null || line.isEmpty()) return false;
        String low = line.toLowerCase(Locale.ROOT);
        return low.contains("proot error: ptrace")
                || low.contains("bad system call")
                || low.contains("sigsys")
                || (low.contains("seccomp") && (low.contains("error") || low.contains("fail") || low.contains("fatal")));
    }

    /** 将日志轮转至 .1 备份（超过 maxBytes 时截断轮转，单份留痕防存储膨胀）。 */
    public static void rotateLogIfNeeded(File logFile, long maxBytes) {
        if (logFile == null || maxBytes <= 0 || !logFile.isFile()) return;
        if (logFile.length() <= maxBytes) return;
        File backup = new File(logFile.getParentFile(), logFile.getName() + ".1");
        try {
            if (backup.exists()) backup.delete();
            if (!logFile.renameTo(backup)) {
                java.nio.file.Files.copy(logFile.toPath(), backup.toPath(),
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                try (RandomAccessFile raf = new RandomAccessFile(logFile, "rw")) {
                    raf.setLength(0);
                }
            }
        } catch (Throwable ignored) {}
    }

    private static boolean isValidIpv4(String ip) {
        if (ip == null || ip.isEmpty()) return false;
        String[] parts = ip.split("\\.", -1);
        if (parts.length != 4) return false;
        for (String p : parts) {
            if (p.isEmpty() || p.length() > 3) return false;
            for (int i = 0; i < p.length(); i++) {
                char c = p.charAt(i);
                if (c < '0' || c > '9') return false;
            }
            int v = Integer.parseInt(p);
            if (v < 0 || v > 255) return false;
        }
        return true;
    }

    private static String sha256Hex(byte[] bytes) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] digest = md.digest(bytes);
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) sb.append(String.format(Locale.ROOT, "%02x", b));
        return sb.toString();
    }
}
