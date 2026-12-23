import com.whaleonebot.LogSecretRedactor;
import com.whaleonebot.ShellRuntimeGuards;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.Collections;

/**
 * 纯 Java 回归测试（v1.3.16 P0-2 & P1）：
 * 验证日志逐行脱敏、flock 内核单实例锁、动态 /etc/resolv.conf SHA-256 守卫、PRoot seccomp 降级识别与日志轮转。
 */
public final class ShellRuntimeHardeningTest {
    private static int passed = 0;

    private static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError("FAIL: " + msg);
        passed++;
    }

    public static void main(String[] args) throws Exception {
        testLogSecretRedactor();
        testDynamicResolvConfSync();
        testFlockInstanceLock();
        testSeccompFallbackAndLogRotate();
        System.out.println("ShellRuntimeHardeningTest OK (" + passed + " checks passed)");
    }

    private static void testLogSecretRedactor() {
        String fakeKey = "sk-" + "proj1234567890abcdef";
        String s1 = LogSecretRedactor.redact("Authorization: Bearer abcdef1234567890 token=mySecretToken999 " + fakeKey);
        check(!s1.contains("abcdef1234567890"), "Bearer token must be redacted");
        check(!s1.contains("mySecretToken999"), "labeled token must be redacted");
        check(!s1.contains(fakeKey), "sk- API key must be redacted");
        check(s1.contains("[已隐藏]"), "redaction marker present");

        String s2 = LogSecretRedactor.redact("\u001B[32mhttps://txz.qq.com/p?k=secret123&f=0\u001B[0m");
        check(!s2.contains("txz.qq.com"), "QQ login QR URL must be redacted");
        check(!s2.contains("\u001B["), "ANSI escape must be stripped");

        String s3 = LogSecretRedactor.redact("normal log: PROOT_SECCOMP=enabled (fast path)");
        check("normal log: PROOT_SECCOMP=enabled (fast path)".equals(s3), "normal log line stays intact");
    }

    private static void testDynamicResolvConfSync() throws Exception {
        File tmpDir = Files.createTempDirectory("whale-dns-test-").toFile();
        try {
            File resolv = new File(tmpDir, "etc/resolv.conf");
            boolean first = ShellRuntimeGuards.syncResolvConfIfChanged(
                    resolv, Arrays.asList("fe80::1%wlan0", "192.168.1.1", "127.0.0.1", "223.5.5.5"));
            check(first, "first sync must write resolv.conf");
            String body = new String(Files.readAllBytes(resolv.toPath()), StandardCharsets.UTF_8);
            check(body.contains("nameserver 192.168.1.1"), "LAN IPv4 DNS preserved");
            check(body.contains("nameserver 223.5.5.5"), "Alidns fallback present");
            check(body.contains("nameserver 119.29.29.29"), "DNSPod fallback present");
            check(!body.contains("fe80::1"), "IPv6 DNS filtered out for IPv4-only alignment");
            check(!body.contains("127.0.0.1"), "loopback DNS filtered out");

            boolean second = ShellRuntimeGuards.syncResolvConfIfChanged(
                    resolv, Arrays.asList("192.168.1.1", "223.5.5.5"));
            check(!second, "identical DNS set must skip redundant write via SHA-256 guard");

            boolean third = ShellRuntimeGuards.syncResolvConfIfChanged(
                    resolv, Collections.singletonList("10.0.0.1"));
            check(third, "changed DNS must trigger atomic update");
        } finally {
            deleteRec(tmpDir);
        }
    }

    private static void testFlockInstanceLock() throws Exception {
        File tmpDir = Files.createTempDirectory("whale-lock-test-").toFile();
        try {
            File lockFile = new File(tmpDir, "container-service.lock");
            ShellRuntimeGuards.InstanceLock lk1 = ShellRuntimeGuards.tryAcquireInstanceLock(lockFile, "test1");
            check(lk1 != null && lk1.isHeld(), "first flock acquisition must succeed");
            lk1.close();
            check(!lk1.isHeld(), "closed lock must no longer be held");
            ShellRuntimeGuards.InstanceLock lk2 = ShellRuntimeGuards.tryAcquireInstanceLock(lockFile, "test2");
            check(lk2 != null && lk2.isHeld(), "re-acquisition after release must succeed");
            lk2.close();
        } finally {
            deleteRec(tmpDir);
        }
    }

    private static void testSeccompFallbackAndLogRotate() throws Exception {
        File tmpDir = Files.createTempDirectory("whale-seccomp-test-").toFile();
        try {
            check(!ShellRuntimeGuards.isSeccompFallbackEnabled(tmpDir), "seccomp enabled by default");
            check(ShellRuntimeGuards.looksLikeSeccompFatalLine("Bad system call (core dumped)"), "detects Bad system call");
            check(!ShellRuntimeGuards.looksLikeSeccompFatalLine("--- container ready ---"), "normal line not seccomp fatal");

            File flag = new File(tmpDir, ShellRuntimeGuards.PROOT_SECCOMP_FALLBACK_FLAG);
            flag.getParentFile().mkdirs();
            Files.write(flag.toPath(), "1".getBytes(StandardCharsets.UTF_8));
            check(ShellRuntimeGuards.isSeccompFallbackEnabled(tmpDir), "detects fallback flag file");

            File log = new File(tmpDir, "container.log");
            Files.write(log.toPath(), new byte[2048]);
            ShellRuntimeGuards.rotateLogIfNeeded(log, 1024);
            File backup = new File(tmpDir, "container.log.1");
            check(backup.isFile() && backup.length() == 2048, "log rotated to .1 when over threshold");
        } finally {
            deleteRec(tmpDir);
        }
    }

    private static void deleteRec(File f) {
        if (f == null || !f.exists()) return;
        File[] list = f.listFiles();
        if (list != null) {
            for (File c : list) deleteRec(c);
        }
        f.delete();
    }
}
