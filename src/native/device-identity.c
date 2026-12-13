/*
 * [layer: environment] 增强版设备身份与防穿帮伪造 shim（LD_PRELOAD）
 *
 * P0 防风控能力（2026-12-05 全量升级）：
 * 1. 构造期（__attribute__((constructor))）读取并缓存 WHALE_FAKE_* 参数后，
 *    立即调用 unsetenv() 擦除 LD_PRELOAD 及全部 WHALE_* 环境变量，避免 NTQQ 进程自检抓到注入痕迹；
 * 2. 按架构（__x86_64__ / __aarch64__）自动匹配真实 Debian 内核版本串，消灭 x86_64 报 arm64 内核穿帮；
 * 3. 拦截 gethostname() / uname() 返回自然桌面主机名与一致内核版本；
 * 4. 固定非回环网卡 MAC（ioctl SIOCGIFHWADDR + getifaddrs AF_PACKET + /sys/class/net/<if>/address），
 *    根治 Linux QQ NT 的 GUID = MD5(/etc/machine-id + MAC) 随网络切换漂移问题；
 * 5. 用户态拦截只读打开 /proc/self/maps、/proc/self/environ、/proc/mounts，
 *    过滤 libwhale-device / libonebot-node-host / LD_PRELOAD / Android dm-erofs 挂载特征。
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netpacket/packet.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/utsname.h>
#include <unistd.h>

#ifndef WHALE_FAKE_HOST
#define WHALE_FAKE_HOST "debian-workstation"
#endif

#ifndef WHALE_FAKE_REL
#if defined(__x86_64__) || defined(_M_X64)
#define WHALE_FAKE_REL "6.1.0-28-amd64"
#elif defined(__aarch64__) || defined(_M_ARM64)
#define WHALE_FAKE_REL "6.1.0-28-arm64"
#else
#define WHALE_FAKE_REL "6.1.0-28-generic"
#endif
#endif

#ifndef WHALE_FAKE_VER
#define WHALE_FAKE_VER "#1 SMP PREEMPT_DYNAMIC Debian 6.1.119-1 (2024-11-22)"
#endif

static char g_host[128] = WHALE_FAKE_HOST;
static char g_rel[128] = WHALE_FAKE_REL;
static char g_ver[192] = WHALE_FAKE_VER;
static unsigned char g_mac[6] = { 0xa8, 0xa1, 0x59, 0x19, 0xc4, 0x52 };
static char g_mac_str[24] = "a8:a1:59:19:c4:52\n";
static char g_spoof_exe[256] = "/opt/QQ/qq";
static int g_has_mac = 0;
static int g_spoof_proc = 0;
static volatile int g_wrapper_loaded = 0;
static int g_inited = 0;

static int (*real_open)(const char *, int, ...) = NULL;
static int (*real_open64)(const char *, int, ...) = NULL;
static int (*real_openat)(int, const char *, int, ...) = NULL;
static int (*real_openat64)(int, const char *, int, ...) = NULL;
static ssize_t (*real_readlink)(const char *, char *, size_t) = NULL;
static ssize_t (*real_readlinkat)(int, const char *, char *, size_t) = NULL;
static int (*real_ioctl)(int, unsigned long, ...) = NULL;
static int (*real_getifaddrs)(struct ifaddrs **) = NULL;
static int (*real_uname)(struct utsname *) = NULL;

static void copy_str(char *dst, size_t dst_sz, const char *src, const char *fallback) {
    const char *v = (src && *src) ? src : fallback;
    if (!v) v = "";
    size_t n = strlen(v);
    if (n >= dst_sz) n = dst_sz - 1;
    memcpy(dst, v, n);
    dst[n] = '\0';
}

static int hex_nibble(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* 纯手写解析 MAC，严禁调用 sscanf()（GCC 14 + glibc 2.38 头文件会重映射为 __isoc23_sscanf@GLIBC_2.38，导致 Debian 12/Ubuntu 22.04/手机 proot 秒退） */
static int parse_mac_str(const char *s, unsigned char out[6]) {
    if (!s || strlen(s) < 17) return 0;
    for (int i = 0; i < 6; i++) {
        int hi = hex_nibble(s[i * 3]);
        int lo = hex_nibble(s[i * 3 + 1]);
        if (hi < 0 || lo < 0) return 0;
        if (i < 5 && s[i * 3 + 2] != ':' && s[i * 3 + 2] != '-') return 0;
        out[i] = (unsigned char)((hi << 4) | lo);
    }
    /* 仅清除多播位（bit 0），保留真实厂商 OUI 的全局单播属性（不再强制置 0x02 LAA 虚拟网卡位） */
    out[0] = (unsigned char)(out[0] & 0xFE);
    return 1;
}

static void derive_mac_from_host(const char *host, unsigned char out[6]) {
    /* 常见桌面物理网卡厂商 OUI（Intel / Realtek / ASUSTeK / Micro-Star，均非 LAA 虚拟位） */
    static const unsigned char REAL_OUIS[4][3] = {
        { 0xa8, 0xa1, 0x59 },
        { 0x00, 0xe0, 0x4c },
        { 0xd8, 0xbb, 0xc1 },
        { 0x70, 0x8b, 0xcd }
    };
    uint32_t h1 = 2166136261u, h2 = 0x811c9dc5u;
    for (const unsigned char *p = (const unsigned char *)host; p && *p; p++) {
        h1 = (h1 ^ *p) * 16777619u;
        h2 = ((h2 << 5) + h2) ^ *p;
    }
    const unsigned char *oui = REAL_OUIS[(h1 >> 24) & 3u];
    out[0] = oui[0];
    out[1] = oui[1];
    out[2] = oui[2];
    out[3] = (unsigned char)(h1 & 0xFF);
    out[4] = (unsigned char)((h2 >> 8) & 0xFF);
    out[5] = (unsigned char)(h2 & 0xFF);
}

static void init_symbols(void) {
    if (!real_open) real_open = (int (*)(const char *, int, ...))dlsym(RTLD_NEXT, "open");
    if (!real_open64) real_open64 = (int (*)(const char *, int, ...))dlsym(RTLD_NEXT, "open64");
    if (!real_openat) real_openat = (int (*)(int, const char *, int, ...))dlsym(RTLD_NEXT, "openat");
    if (!real_openat64) real_openat64 = (int (*)(int, const char *, int, ...))dlsym(RTLD_NEXT, "openat64");
    if (!real_readlink) real_readlink = (ssize_t (*)(const char *, char *, size_t))dlsym(RTLD_NEXT, "readlink");
    if (!real_readlinkat) real_readlinkat = (ssize_t (*)(int, const char *, char *, size_t))dlsym(RTLD_NEXT, "readlinkat");
    if (!real_ioctl) real_ioctl = (int (*)(int, unsigned long, ...))dlsym(RTLD_NEXT, "ioctl");
    if (!real_getifaddrs) real_getifaddrs = (int (*)(struct ifaddrs **))dlsym(RTLD_NEXT, "getifaddrs");
    if (!real_uname) real_uname = (int (*)(struct utsname *))dlsym(RTLD_NEXT, "uname");
}

__attribute__((constructor))
static void whale_identity_init(void) {
    if (g_inited) return;
    g_inited = 1;
    init_symbols();

    copy_str(g_host, sizeof(g_host), getenv("WHALE_FAKE_HOSTNAME"), WHALE_FAKE_HOST);
    copy_str(g_rel, sizeof(g_rel), getenv("WHALE_FAKE_KERNEL_RELEASE"), WHALE_FAKE_REL);
    copy_str(g_ver, sizeof(g_ver), getenv("WHALE_FAKE_KERNEL_VERSION"), WHALE_FAKE_VER);

    const char *env_mac = getenv("WHALE_FAKE_MAC");
    if (env_mac && parse_mac_str(env_mac, g_mac)) {
        g_has_mac = 1;
    } else if (getenv("WHALE_FAKE_HOSTNAME") && *getenv("WHALE_FAKE_HOSTNAME")) {
        derive_mac_from_host(g_host, g_mac);
        g_has_mac = 1;
    }
    if (g_has_mac) {
        snprintf(g_mac_str, sizeof(g_mac_str), "%02x:%02x:%02x:%02x:%02x:%02x\n",
                 g_mac[0], g_mac[1], g_mac[2], g_mac[3], g_mac[4], g_mac[5]);
    }

    const char *env_spoof_proc = getenv("WHALE_SPOOF_PROC");
    if (env_spoof_proc && strcmp(env_spoof_proc, "1") == 0) {
        g_spoof_proc = 1;
    }
    const char *env_spoof_exe = getenv("WHALE_SPOOF_EXE");
    if (env_spoof_exe && env_spoof_exe[0] == '/') {
        copy_str(g_spoof_exe, sizeof(g_spoof_exe), env_spoof_exe, "/opt/QQ/qq");
    }
    const char *env_arm_now = getenv("WHALE_SPOOF_EXE_NOW");
    if (env_arm_now && strcmp(env_arm_now, "1") == 0) {
        g_wrapper_loaded = 1;
    }

    /* 若未显式要求保留环境（如烟测），立即擦除自爆变量，防止进程自检抓取 LD_PRELOAD / WHALE_* */
    const char *keep = getenv("WHALE_KEEP_ENV");
    if (!keep || strcmp(keep, "1") != 0) {
        unsetenv("LD_PRELOAD");
        unsetenv("WHALE_FAKE_HOSTNAME");
        unsetenv("WHALE_FAKE_KERNEL_RELEASE");
        unsetenv("WHALE_FAKE_KERNEL_VERSION");
        unsetenv("WHALE_FAKE_MAC");
        unsetenv("WHALE_SPOOF_PROC");
        unsetenv("WHALE_SPOOF_EXE");
        unsetenv("WHALE_SPOOF_EXE_NOW");
    }
}

static int make_mem_fd(const char *data, size_t len) {
    int fd = -1;
#ifdef __NR_memfd_create
    fd = (int)syscall(__NR_memfd_create, "anon", 0);
#endif
    if (fd < 0) {
        char tmpl[] = "/tmp/.whprocXXXXXX";
        fd = mkstemp(tmpl);
        if (fd >= 0) unlink(tmpl);
    }
    if (fd < 0) return -1;
    size_t off = 0;
    while (off < len) {
        ssize_t w = write(fd, data + off, len - off);
        if (w < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (w == 0) break;
        off += (size_t)w;
    }
    lseek(fd, 0, SEEK_SET);
    return fd;
}

static char *read_all_fd(int fd, size_t *out_len) {
    size_t cap = 16384, len = 0;
    char *buf = (char *)malloc(cap + 1);
    if (!buf) return NULL;
    for (;;) {
        if (len + 4096 > cap) {
            if (cap >= 4 * 1024 * 1024) break;
            cap *= 2;
            char *nb = (char *)realloc(buf, cap + 1);
            if (!nb) { free(buf); return NULL; }
            buf = nb;
        }
        ssize_t r = read(fd, buf + len, 4096);
        if (r < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (r == 0) break;
        len += (size_t)r;
    }
    buf[len] = '\0';
    if (out_len) *out_len = len;
    return buf;
}

static int is_proc_self_file(const char *path, const char *suffix) {
    if (!path || strncmp(path, "/proc/", 6) != 0) return 0;
    const char *rest = path + 6;
    if (strncmp(rest, "self/", 5) == 0) {
        return strcmp(rest + 5, suffix) == 0;
    }
    if (strcmp(rest, suffix) == 0) return 1;
    char pidbuf[32];
    snprintf(pidbuf, sizeof(pidbuf), "%d/%s", (int)getpid(), suffix);
    return strcmp(rest, pidbuf) == 0;
}

static int is_sys_net_mac(const char *path) {
    if (!g_has_mac || !path) return 0;
    const char *prefix = "/sys/class/net/";
    size_t plen = strlen(prefix);
    if (strncmp(path, prefix, plen) != 0) return 0;
    const char *iface = path + plen;
    const char *slash = strchr(iface, '/');
    if (!slash) return 0;
    if (strcmp(slash, "/address") != 0) return 0;
    if ((size_t)(slash - iface) == 2 && strncmp(iface, "lo", 2) == 0) return 0;
    return 1;
}

static int is_proc_self_task_comm(const char *path) {
    if (!path || strncmp(path, "/proc/", 6) != 0) return 0;
    const char *rest = path + 6;
    if (strncmp(rest, "self/task/", 10) == 0) {
        const char *slash = strchr(rest + 10, '/');
        return slash && strcmp(slash, "/comm") == 0;
    }
    char prefix[40];
    snprintf(prefix, sizeof(prefix), "%d/task/", (int)getpid());
    size_t plen = strlen(prefix);
    if (strncmp(rest, prefix, plen) == 0) {
        const char *slash = strchr(rest + plen, '/');
        return slash && strcmp(slash, "/comm") == 0;
    }
    return 0;
}

static int is_proc_filtered_target(const char *path) {
    if (!path) return 0;
    if (strcmp(path, "/proc/version") == 0) return 1;
    if (g_spoof_proc) {
        if (is_proc_self_file(path, "cgroup")) return 1;
        if (g_wrapper_loaded && (is_proc_self_file(path, "cmdline")
                                 || is_proc_self_file(path, "comm")
                                 || is_proc_self_task_comm(path))) return 1;
    }
    return is_proc_self_file(path, "maps")
        || is_proc_self_file(path, "smaps")
        || is_proc_self_file(path, "status")
        || is_proc_self_file(path, "environ")
        || is_proc_self_file(path, "mounts")
        || is_proc_self_file(path, "mountinfo");
}

static void maybe_arm_on_path(const char *path) {
    if (!g_wrapper_loaded && path && strstr(path, "wrapper.node") != NULL) {
        g_wrapper_loaded = 1;
    }
}

static int resolve_openat_path(int dirfd, const char *path, char *buf, size_t buf_sz) {
    if (!path || !buf || buf_sz < 16) return 0;
    if (path[0] == '/') {
        copy_str(buf, buf_sz, path, "");
        return 1;
    }
    if (dirfd == AT_FDCWD) {
        char cwd[256];
        if (!getcwd(cwd, sizeof(cwd))) return 0;
        snprintf(buf, buf_sz, "%s/%s", cwd, path);
        return 1;
    }
    char fdlink[64], dirpath[256];
    snprintf(fdlink, sizeof(fdlink), "/proc/self/fd/%d", dirfd);
    ssize_t n = real_readlink ? real_readlink(fdlink, dirpath, sizeof(dirpath) - 1) : -1;
    if (n <= 0) return 0;
    dirpath[n] = '\0';
    snprintf(buf, buf_sz, "%s/%s", dirpath, path);
    return 1;
}

static int filter_proc_fd(const char *path, int raw_fd) {
    if (raw_fd < 0) return raw_fd;
    if (is_proc_self_file(path, "maps") || is_proc_self_file(path, "smaps")) {
        size_t len = 0;
        char *src = read_all_fd(raw_fd, &len);
        close(raw_fd);
        if (!src) return -1;
        char *out = (char *)malloc(len + 1);
        if (!out) { free(src); return -1; }
        size_t olen = 0;
        char *p = src;
        int is_smaps = is_proc_self_file(path, "smaps");
        int hiding_smap_block = 0;
        while (*p) {
            char *nl = strchr(p, '\n');
            size_t llen = nl ? (size_t)(nl - p + 1) : strlen(p);
            char saved = p[llen];
            p[llen] = '\0';
            int is_header = (!is_smaps) || (strchr(p, '-') != NULL && isxdigit((unsigned char)p[0]));
            int hide = 0;
            if (is_header) {
                hide = (strstr(p, "libwhale-device") != NULL
                        || strstr(p, "libonebot-node-host") != NULL
                        || strstr(p, "/opt/whale/") != NULL
                        || strstr(p, "loader.node") != NULL
                        || strstr(p, "whale-onebot") != NULL
                        || strstr(p, "com.whaleonebot") != NULL
                        || strstr(p, "native-cache") != NULL
                        || strstr(p, "native-shim") != NULL
                        || strstr(p, "libexec/proot") != NULL
                        || strstr(p, "/proot") != NULL
                        || strstr(p, "/data/data/") != NULL
                        || strstr(p, "/data/user/") != NULL
                        || strstr(p, "/apex/") != NULL
                        || strstr(p, "/system/bin/") != NULL
                        || strstr(p, "/vendor/lib") != NULL);
                hiding_smap_block = is_smaps ? hide : 0;
            } else {
                hide = hiding_smap_block;
            }
            p[llen] = saved;
            if (!hide) {
                memcpy(out + olen, p, llen);
                olen += llen;
            }
            p += llen;
        }
        int mfd = make_mem_fd(out, olen);
        free(out);
        free(src);
        return mfd;
    }
    if (is_proc_self_file(path, "status")) {
        size_t len = 0;
        char *src = read_all_fd(raw_fd, &len);
        close(raw_fd);
        if (!src) return -1;
        char *out = (char *)malloc(len + 512);
        if (!out) { free(src); return -1; }
        size_t olen = 0;
        char *p = src;
        unsigned int eff_uid = (unsigned int)getuid();
        unsigned int eff_gid = (unsigned int)getgid();
        /* PRoot --root-id 或 Docker root 下 uid=0 会与 cgroup 的 user-1000.slice 矛盾，统一对齐为 1000 */
        if (g_spoof_proc && eff_uid == 0) eff_uid = 1000;
        if (g_spoof_proc && eff_gid == 0) eff_gid = 1000;
        while (*p) {
            char *nl = strchr(p, '\n');
            size_t llen = nl ? (size_t)(nl - p + 1) : strlen(p);
            if (strncmp(p, "TracerPid:", 10) == 0) {
                static const char clean_tp[] = "TracerPid:\t0\n";
                memcpy(out + olen, clean_tp, sizeof(clean_tp) - 1);
                olen += sizeof(clean_tp) - 1;
            } else if (g_spoof_proc && strncmp(p, "Uid:", 4) == 0) {
                char uline[96];
                int n = snprintf(uline, sizeof(uline), "Uid:\t%u\t%u\t%u\t%u\n", eff_uid, eff_uid, eff_uid, eff_uid);
                if (n > 0) { memcpy(out + olen, uline, (size_t)n); olen += (size_t)n; }
            } else if (g_spoof_proc && strncmp(p, "Gid:", 4) == 0) {
                char gline[96];
                int n = snprintf(gline, sizeof(gline), "Gid:\t%u\t%u\t%u\t%u\n", eff_gid, eff_gid, eff_gid, eff_gid);
                if (n > 0) { memcpy(out + olen, gline, (size_t)n); olen += (size_t)n; }
            } else {
                memcpy(out + olen, p, llen);
                olen += llen;
            }
            p += llen;
        }
        int mfd = make_mem_fd(out, olen);
        free(out);
        free(src);
        return mfd;
    }
    if (strcmp(path, "/proc/version") == 0) {
        close(raw_fd);
        char vbuf[512];
        int n = snprintf(vbuf, sizeof(vbuf),
            "Linux version %s (debian-kernel@lists.debian.org) (gcc-12 (Debian 12.2.0-14) 12.2.0, GNU ld (GNU Binutils for Debian) 2.40) %s\n",
            g_rel, g_ver);
        if (n < 0) n = 0;
        return make_mem_fd(vbuf, (size_t)n);
    }
    if (g_spoof_proc && is_proc_self_file(path, "cgroup")) {
        close(raw_fd);
        static const char clean_cgroup[] = "0::/user.slice/user-1000.slice/session-2.scope\n";
        return make_mem_fd(clean_cgroup, sizeof(clean_cgroup) - 1);
    }
    if (g_spoof_proc && g_wrapper_loaded && is_proc_self_file(path, "cmdline")) {
        close(raw_fd);
        /* 纯净官方主进程 cmdline（绝不伪造 --no-sandbox 或 --type=renderer） */
        size_t elen = strlen(g_spoof_exe);
        char cbuf[264];
        if (elen >= sizeof(cbuf) - 1) elen = sizeof(cbuf) - 2;
        memcpy(cbuf, g_spoof_exe, elen);
        cbuf[elen] = '\0';
        return make_mem_fd(cbuf, elen + 1);
    }
    if (g_spoof_proc && g_wrapper_loaded && (is_proc_self_file(path, "comm") || is_proc_self_task_comm(path))) {
        size_t len = 0;
        char *src = read_all_fd(raw_fd, &len);
        close(raw_fd);
        if (!src) return -1;
        /* 若当前线程名仍为 node，伪装为 qq；若已被 wrapper.node 改为 MainThread 等官方线程名则原样保留 */
        int is_node = (strncmp(src, "node", 4) == 0 && (src[4] == '\n' || src[4] == '\0'));
        int mfd = is_node ? make_mem_fd("qq\n", 3) : make_mem_fd(src, len);
        free(src);
        return mfd;
    }
    if (is_proc_self_file(path, "environ")) {
        size_t len = 0;
        char *src = read_all_fd(raw_fd, &len);
        close(raw_fd);
        if (!src) return -1;
        char *out = (char *)malloc(len + 1);
        if (!out) { free(src); return -1; }
        size_t olen = 0;
        size_t pos = 0;
        while (pos < len) {
            size_t elen = strlen(src + pos);
            const char *entry = src + pos;
            int hide = (strncmp(entry, "LD_PRELOAD=", 11) == 0
                        || strncmp(entry, "WHALE_", 6) == 0);
            if (!hide && elen > 0) {
                memcpy(out + olen, entry, elen + 1);
                olen += elen + 1;
            }
            pos += elen + 1;
        }
        int mfd = make_mem_fd(out, olen);
        free(out);
        free(src);
        return mfd;
    }
    if (is_proc_self_file(path, "mounts")) {
        close(raw_fd);
        static const char clean_mounts[] =
            "/dev/sda1 / ext4 rw,relatime,errors=remount-ro 0 0\n"
            "proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0\n"
            "sysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0\n"
            "devtmpfs /dev devtmpfs rw,nosuid,relatime,mode=755 0 0\n"
            "devpts /dev/pts devpts rw,nosuid,noexec,relatime,gid=5,mode=620,ptmxmode=000 0 0\n"
            "tmpfs /run tmpfs rw,nosuid,nodev,noexec,relatime,mode=755 0 0\n"
            "tmpfs /tmp tmpfs rw,nosuid,nodev,relatime 0 0\n";
        return make_mem_fd(clean_mounts, sizeof(clean_mounts) - 1);
    }
    if (is_proc_self_file(path, "mountinfo")) {
        close(raw_fd);
        static const char clean_mountinfo[] =
            "26 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw,errors=remount-ro\n"
            "27 26 0:21 / /proc rw,nosuid,nodev,noexec,relatime shared:2 - proc proc rw\n"
            "28 26 0:22 / /sys rw,nosuid,nodev,noexec,relatime shared:3 - sysfs sysfs rw\n"
            "29 26 0:5 / /dev rw,nosuid,relatime shared:4 - devtmpfs udev rw,mode=755\n"
            "30 29 0:23 / /dev/pts rw,nosuid,noexec,relatime shared:5 - devpts devpts rw,gid=5,mode=620,ptmxmode=000\n"
            "31 26 0:24 / /run rw,nosuid,nodev,noexec,relatime shared:6 - tmpfs tmpfs rw,mode=755\n"
            "32 26 0:25 / /tmp rw,nosuid,nodev,relatime shared:7 - tmpfs tmpfs rw\n";
        return make_mem_fd(clean_mountinfo, sizeof(clean_mountinfo) - 1);
    }
    return raw_fd;
}

#ifdef __cplusplus
extern "C" {
#endif

int gethostname(char *name, size_t len) {
    if (!g_inited) whale_identity_init();
    if (!name || !len) return -1;
    size_t n = strlen(g_host);
    if (n > len - 1) n = len - 1;
    memcpy(name, g_host, n);
    name[n] = '\0';
    return 0;
}

int uname(struct utsname *buf) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    if (!real_uname) return -1;
    int r = real_uname(buf);
    if (r == 0 && buf) {
        strncpy(buf->nodename, g_host, sizeof(buf->nodename) - 1);
        buf->nodename[sizeof(buf->nodename) - 1] = '\0';
        strncpy(buf->release, g_rel, sizeof(buf->release) - 1);
        buf->release[sizeof(buf->release) - 1] = '\0';
        strncpy(buf->version, g_ver, sizeof(buf->version) - 1);
        buf->version[sizeof(buf->version) - 1] = '\0';
    }
    return r;
}

int ioctl(int fd, unsigned long request, ...) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    va_list ap;
    va_start(ap, request);
    void *arg = va_arg(ap, void *);
    va_end(ap);
    if (!real_ioctl) { errno = ENOSYS; return -1; }
    int r = real_ioctl(fd, request, arg);
    if (r == 0 && g_has_mac && request == SIOCGIFHWADDR && arg != NULL) {
        struct ifreq *ifr = (struct ifreq *)arg;
        if (strcmp(ifr->ifr_name, "lo") != 0) {
            memcpy(ifr->ifr_hwaddr.sa_data, g_mac, 6);
        }
    }
    return r;
}

int getifaddrs(struct ifaddrs **ifap) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    if (!real_getifaddrs) { errno = ENOSYS; return -1; }
    int r = real_getifaddrs(ifap);
    if (r == 0 && g_has_mac && ifap && *ifap) {
        for (struct ifaddrs *ifa = *ifap; ifa != NULL; ifa = ifa->ifa_next) {
            if (!ifa->ifa_name || strcmp(ifa->ifa_name, "lo") == 0) continue;
            if (ifa->ifa_addr && ifa->ifa_addr->sa_family == AF_PACKET) {
                struct sockaddr_ll *sll = (struct sockaddr_ll *)ifa->ifa_addr;
                if (sll->sll_halen == 6) {
                    memcpy(sll->sll_addr, g_mac, 6);
                }
            }
        }
    }
    return r;
}

int open(const char *path, int flags, ...) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap;
        va_start(ap, flags);
        mode = (mode_t)va_arg(ap, int);
        va_end(ap);
    }
    maybe_arm_on_path(path);
    if ((flags & O_ACCMODE) == O_RDONLY && path) {
        if (is_sys_net_mac(path)) return make_mem_fd(g_mac_str, strlen(g_mac_str));
        if (is_proc_filtered_target(path)) {
            int raw = real_open(path, flags, mode);
            return filter_proc_fd(path, raw);
        }
    }
    return real_open(path, flags, mode);
}

int open64(const char *path, int flags, ...) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap;
        va_start(ap, flags);
        mode = (mode_t)va_arg(ap, int);
        va_end(ap);
    }
    maybe_arm_on_path(path);
    if ((flags & O_ACCMODE) == O_RDONLY && path) {
        if (is_sys_net_mac(path)) return make_mem_fd(g_mac_str, strlen(g_mac_str));
        if (is_proc_filtered_target(path)) {
            int raw = (real_open64 ? real_open64 : real_open)(path, flags, mode);
            return filter_proc_fd(path, raw);
        }
    }
    return (real_open64 ? real_open64 : real_open)(path, flags, mode);
}

int openat(int dirfd, const char *path, int flags, ...) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap;
        va_start(ap, flags);
        mode = (mode_t)va_arg(ap, int);
        va_end(ap);
    }
    maybe_arm_on_path(path);
    if ((flags & O_ACCMODE) == O_RDONLY && path) {
        char resolved[512];
        const char *full = (path[0] == '/') ? path : (resolve_openat_path(dirfd, path, resolved, sizeof(resolved)) ? resolved : NULL);
        if (full) {
            maybe_arm_on_path(full);
            if (is_sys_net_mac(full)) return make_mem_fd(g_mac_str, strlen(g_mac_str));
            if (is_proc_filtered_target(full)) {
                int raw = real_openat(dirfd, path, flags, mode);
                return filter_proc_fd(full, raw);
            }
        }
    }
    return real_openat(dirfd, path, flags, mode);
}

int openat64(int dirfd, const char *path, int flags, ...) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap;
        va_start(ap, flags);
        mode = (mode_t)va_arg(ap, int);
        va_end(ap);
    }
    maybe_arm_on_path(path);
    if ((flags & O_ACCMODE) == O_RDONLY && path) {
        char resolved[512];
        const char *full = (path[0] == '/') ? path : (resolve_openat_path(dirfd, path, resolved, sizeof(resolved)) ? resolved : NULL);
        if (full) {
            maybe_arm_on_path(full);
            if (is_sys_net_mac(full)) return make_mem_fd(g_mac_str, strlen(g_mac_str));
            if (is_proc_filtered_target(full)) {
                int raw = (real_openat64 ? real_openat64 : real_openat)(dirfd, path, flags, mode);
                return filter_proc_fd(full, raw);
            }
        }
    }
    return (real_openat64 ? real_openat64 : real_openat)(dirfd, path, flags, mode);
}

ssize_t readlink(const char *path, char *buf, size_t bufsiz) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    if (g_spoof_proc && g_wrapper_loaded && path && buf && bufsiz > 0 && is_proc_self_file(path, "exe")) {
        size_t n = strlen(g_spoof_exe);
        if (n > bufsiz) n = bufsiz;
        memcpy(buf, g_spoof_exe, n);
        return (ssize_t)n;
    }
    if (!real_readlink) { errno = ENOSYS; return -1; }
    return real_readlink(path, buf, bufsiz);
}

ssize_t readlinkat(int dirfd, const char *path, char *buf, size_t bufsiz) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    if (g_spoof_proc && g_wrapper_loaded && path && buf && bufsiz > 0) {
        char resolved[512];
        const char *full = (path[0] == '/') ? path : (resolve_openat_path(dirfd, path, resolved, sizeof(resolved)) ? resolved : NULL);
        if (full && is_proc_self_file(full, "exe")) {
            size_t n = strlen(g_spoof_exe);
            if (n > bufsiz) n = bufsiz;
            memcpy(buf, g_spoof_exe, n);
            return (ssize_t)n;
        }
    }
    if (!real_readlinkat) { errno = ENOSYS; return -1; }
    return real_readlinkat(dirfd, path, buf, bufsiz);
}

#ifdef __cplusplus
}
#endif
