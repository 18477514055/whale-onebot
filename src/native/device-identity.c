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
#include <netdb.h>
#include <net/if.h>
#include <netinet/in.h>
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
static int g_ipv4_only = 0;
static volatile int g_wrapper_loaded = 0;
static int g_inited = 0;

static int (*real_open)(const char *, int, ...) = NULL;
static int (*real_open64)(const char *, int, ...) = NULL;
static int (*real_openat)(int, const char *, int, ...) = NULL;
static int (*real_openat64)(int, const char *, int, ...) = NULL;
static FILE *(*real_fopen)(const char *, const char *) = NULL;
static FILE *(*real_fopen64)(const char *, const char *) = NULL;
static ssize_t (*real_readlink)(const char *, char *, size_t) = NULL;
static ssize_t (*real_readlinkat)(int, const char *, char *, size_t) = NULL;
static int (*real_ioctl)(int, unsigned long, ...) = NULL;
static int (*real_getifaddrs)(struct ifaddrs **) = NULL;
static int (*real_uname)(struct utsname *) = NULL;
static int (*real_connect)(int, const struct sockaddr *, socklen_t) = NULL;
static int (*real_getaddrinfo)(const char *, const char *, const struct addrinfo *, struct addrinfo **) = NULL;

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
    if (!real_fopen) real_fopen = (FILE *(*)(const char *, const char *))dlsym(RTLD_NEXT, "fopen");
    if (!real_fopen64) real_fopen64 = (FILE *(*)(const char *, const char *))dlsym(RTLD_NEXT, "fopen64");
    if (!real_readlink) real_readlink = (ssize_t (*)(const char *, char *, size_t))dlsym(RTLD_NEXT, "readlink");
    if (!real_readlinkat) real_readlinkat = (ssize_t (*)(int, const char *, char *, size_t))dlsym(RTLD_NEXT, "readlinkat");
    if (!real_ioctl) real_ioctl = (int (*)(int, unsigned long, ...))dlsym(RTLD_NEXT, "ioctl");
    if (!real_getifaddrs) real_getifaddrs = (int (*)(struct ifaddrs **))dlsym(RTLD_NEXT, "getifaddrs");
    if (!real_uname) real_uname = (int (*)(struct utsname *))dlsym(RTLD_NEXT, "uname");
    if (!real_connect) real_connect = (int (*)(int, const struct sockaddr *, socklen_t))dlsym(RTLD_NEXT, "connect");
    if (!real_getaddrinfo) real_getaddrinfo = (int (*)(const char *, const char *, const struct addrinfo *, struct addrinfo **))dlsym(RTLD_NEXT, "getaddrinfo");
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
    const char *env_ipv4_only = getenv("WHALE_MSF_IPV4_ONLY");
    if (env_ipv4_only && strcmp(env_ipv4_only, "1") == 0) {
        g_ipv4_only = 1;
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
        unsetenv("WHALE_MSF_IPV4_ONLY");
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

static int is_all_digits(const char *s, size_t n) {
    if (n == 0 || n > 12) return 0;
    for (size_t i = 0; i < n; i++) {
        if (s[i] < '0' || s[i] > '9') return 0;
    }
    return 1;
}

static int parse_positive_int(const char *s, size_t n) {
    int v = 0;
    for (size_t i = 0; i < n; i++) {
        v = v * 10 + (s[i] - '0');
    }
    return v;
}

static int is_self_pid_or_tid(int id) {
    if (id <= 0) return 0;
    if (id == (int)getpid()) return 1;
#ifdef SYS_gettid
    if (id == (int)syscall(SYS_gettid)) return 1;
#endif
    char task_path[64];
    snprintf(task_path, sizeof(task_path), "/proc/self/task/%d", id);
    return access(task_path, F_OK) == 0;
}

/* 匹配 /proc/self/<suffix>、/proc/thread-self/<suffix>、/proc/<pid|tid>/<suffix>、
 * /proc/(self|thread-self|<pid>)/task/<tid>/<suffix> 以及顶级 /proc/<suffix>（如 /proc/mounts）。
 * 根治 wrapper.node O3 模块通过 /proc/self/task/%d/maps 与 /proc/%d/status 绕过只认 getpid() 的旧过滤。 */
static int is_proc_self_file(const char *path, const char *suffix) {
    if (!path || strncmp(path, "/proc/", 6) != 0) return 0;
    const char *rest = path + 6;
    if (strcmp(rest, suffix) == 0) return 1;

    const char *after_owner = NULL;
    if (strncmp(rest, "self/", 5) == 0) {
        after_owner = rest + 5;
    } else if (strncmp(rest, "thread-self/", 12) == 0) {
        after_owner = rest + 12;
    } else {
        const char *slash = strchr(rest, '/');
        if (slash && is_all_digits(rest, (size_t)(slash - rest))) {
            int id = parse_positive_int(rest, (size_t)(slash - rest));
            if (is_self_pid_or_tid(id)) {
                after_owner = slash + 1;
            }
        }
    }
    if (!after_owner) return 0;
    if (strcmp(after_owner, suffix) == 0) return 1;
    if (strncmp(after_owner, "task/", 5) == 0) {
        const char *tid_start = after_owner + 5;
        const char *slash = strchr(tid_start, '/');
        if (slash && is_all_digits(tid_start, (size_t)(slash - tid_start))) {
            return strcmp(slash + 1, suffix) == 0;
        }
    }
    return 0;
}

static int is_global_unicast_ipv6(const struct in6_addr *addr6) {
    if (!addr6) return 0;
    /* 2000::/3 覆盖全部公网 IPv6（含 2409:...），放行 ::1 回环、::ffff:0:0/96 IPv4 映射、fe80::/10 链路本地与 fc00::/7 */
    return (addr6->s6_addr[0] & 0xe0) == 0x20;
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
        char *out = (char *)malloc(len + 4096);
        if (!out) { free(src); return -1; }
        size_t olen = 0;
        size_t ocap = len + 4096;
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
            const char *rootfs_mark = NULL;
            if (is_header) {
                rootfs_mark = strstr(p, "/files/rootfs/");
                int has_android_data = (strstr(p, "/data/data/") != NULL || strstr(p, "/data/user/") != NULL);
                hide = (strstr(p, "libwhale-device") != NULL
                        || strstr(p, "libonebot-node-host") != NULL
                        || strstr(p, "/opt/whale/") != NULL
                        || strstr(p, "loader.node") != NULL
                        || strstr(p, "whale-onebot") != NULL
                        || strstr(p, "native-cache") != NULL
                        || strstr(p, "native-shim") != NULL
                        || strstr(p, "libexec/proot") != NULL
                        || strstr(p, "/proot") != NULL
                        || strstr(p, "/apex/") != NULL
                        || strstr(p, "/system/bin/") != NULL
                        || strstr(p, "/system/lib") != NULL
                        || strstr(p, "/vendor/lib") != NULL
                        || (has_android_data && !rootfs_mark)
                        || (!rootfs_mark && strstr(p, "com.whaleonebot") != NULL));
                hiding_smap_block = is_smaps ? hide : 0;
            } else {
                hide = hiding_smap_block;
            }
            if (!hide) {
                /* Android PRoot 宿主机内核会在 /proc/maps 写出 /data/data/<pkg>/files/rootfs/...：
                 * 不能整行删掉（否则 wrapper.node 与 libc 会全消失），而是剥离 rootfs 宿主机前缀还原标准 Linux 路径，
                 * 并在 wrapper.node 加载后把 node 主程序路径统一伪装为 /opt/QQ/qq。 */
                const char *write_src = p;
                size_t write_len = llen;
                char rewrite_buf[1024];
                if (is_header && llen < sizeof(rewrite_buf) - 64) {
                    const char *path_pos = strchr(p, '/');
                    if (path_pos) {
                        size_t prefix_len = (size_t)(path_pos - p);
                        const char *clean_path = path_pos;
                        if (rootfs_mark && rootfs_mark >= path_pos) {
                            clean_path = rootfs_mark + 13; /* 指向 "/files/rootfs" 末尾的 '/' */
                        }
                        if (g_spoof_proc && g_wrapper_loaded &&
                            (strncmp(clean_path, "/usr/local/node/bin/node", 24) == 0
                             || strncmp(clean_path, "/usr/local/bin/node", 19) == 0
                             || strncmp(clean_path, "/usr/bin/node", 13) == 0)) {
                            const char *tail = strchr(clean_path, '\n');
                            int n = snprintf(rewrite_buf, sizeof(rewrite_buf), "%.*s%s%s",
                                             (int)prefix_len, p, g_spoof_exe, tail ? "\n" : "");
                            if (n > 0 && (size_t)n < sizeof(rewrite_buf)) {
                                write_src = rewrite_buf;
                                write_len = (size_t)n;
                            }
                        } else if (clean_path != path_pos) {
                            size_t cplen = strlen(clean_path);
                            if (prefix_len + cplen < sizeof(rewrite_buf)) {
                                memcpy(rewrite_buf, p, prefix_len);
                                memcpy(rewrite_buf + prefix_len, clean_path, cplen);
                                write_src = rewrite_buf;
                                write_len = prefix_len + cplen;
                            }
                        }
                    }
                }
                if (olen + write_len > ocap) {
                    ocap = (olen + write_len) * 2;
                    char *nb = (char *)realloc(out, ocap);
                    if (!nb) { p[llen] = saved; free(out); free(src); return -1; }
                    out = nb;
                }
                memcpy(out + olen, write_src, write_len);
                olen += write_len;
            }
            p[llen] = saved;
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
    if (r == 0 && ifap && *ifap) {
        struct ifaddrs *prev = NULL;
        struct ifaddrs *ifa = *ifap;
        while (ifa != NULL) {
            if (g_ipv4_only && prev != NULL && ifa->ifa_addr && ifa->ifa_addr->sa_family == AF_INET6) {
                const struct sockaddr_in6 *sin6 = (const struct sockaddr_in6 *)ifa->ifa_addr;
                if (is_global_unicast_ipv6(&sin6->sin6_addr)) {
                    /* 保持头指针 *ifap 不变，确保 freeifaddrs(*ifap) 仍释放原分配块 */
                    prev->ifa_next = ifa->ifa_next;
                    ifa = ifa->ifa_next;
                    continue;
                }
            }
            if (g_has_mac && ifa->ifa_name && strcmp(ifa->ifa_name, "lo") != 0) {
                if (ifa->ifa_addr && ifa->ifa_addr->sa_family == AF_PACKET) {
                    struct sockaddr_ll *sll = (struct sockaddr_ll *)ifa->ifa_addr;
                    if (sll->sll_halen == 6) {
                        memcpy(sll->sll_addr, g_mac, 6);
                    }
                }
            }
            prev = ifa;
            ifa = ifa->ifa_next;
        }
    }
    return r;
}

int connect(int sockfd, const struct sockaddr *addr, socklen_t addrlen) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    if (g_ipv4_only && addr && addr->sa_family == AF_INET6 && addrlen >= sizeof(struct sockaddr_in6)) {
        const struct sockaddr_in6 *sin6 = (const struct sockaddr_in6 *)addr;
        if (is_global_unicast_ipv6(&sin6->sin6_addr)) {
            errno = ENETUNREACH;
            return -1;
        }
    }
    if (!real_connect) { errno = ENOSYS; return -1; }
    return real_connect(sockfd, addr, addrlen);
}

int getaddrinfo(const char *node, const char *service, const struct addrinfo *hints, struct addrinfo **res) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    if (!real_getaddrinfo) return EAI_SYSTEM;
    if (g_ipv4_only && node && *node && strchr(node, ':') == NULL && (!hints || hints->ai_family == AF_UNSPEC)) {
        struct addrinfo v4_hints;
        if (hints) {
            memcpy(&v4_hints, hints, sizeof(v4_hints));
        } else {
            memset(&v4_hints, 0, sizeof(v4_hints));
        }
        v4_hints.ai_family = AF_INET;
        int r4 = real_getaddrinfo(node, service, &v4_hints, res);
        if (r4 == 0) return 0;
    }
    return real_getaddrinfo(node, service, hints, res);
}

static FILE *whale_fopen_impl(const char *path, const char *mode, FILE *(*orig)(const char *, const char *)) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    maybe_arm_on_path(path);
    if (path && mode && mode[0] == 'r' && strchr(mode, '+') == NULL) {
        if (is_sys_net_mac(path)) {
            int fd = make_mem_fd(g_mac_str, strlen(g_mac_str));
            if (fd >= 0) {
                FILE *fp = fdopen(fd, "r");
                if (fp) return fp;
                close(fd);
            }
        }
        if (is_proc_filtered_target(path) && real_open) {
            int raw = real_open(path, O_RDONLY | O_CLOEXEC);
            if (raw >= 0) {
                int mfd = filter_proc_fd(path, raw);
                if (mfd >= 0) {
                    FILE *fp = fdopen(mfd, "r");
                    if (fp) return fp;
                    close(mfd);
                }
            }
        }
    }
    if (!orig) { errno = ENOSYS; return NULL; }
    return orig(path, mode);
}

FILE *fopen(const char *path, const char *mode) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    return whale_fopen_impl(path, mode, real_fopen);
}

FILE *fopen64(const char *path, const char *mode) {
    if (!g_inited) whale_identity_init();
    init_symbols();
    return whale_fopen_impl(path, mode, real_fopen64 ? real_fopen64 : real_fopen);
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
