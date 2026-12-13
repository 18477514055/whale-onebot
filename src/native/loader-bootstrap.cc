// [layer: protocol] QQ 原生桥加载器（loader.node）：在运行期按自身所在目录解析同目录下的
// libonebot-node-host.so，彻底消除编译期硬编码的宿主机绝对路径（根治 P3 补偿层）。
// 优先级：1) 环境变量 WHALE_NODE_HOST_LIB（显式覆盖）；2) loader.node 同目录 libonebot-node-host.so。
#include <node_api.h>
#include <dlfcn.h>
#include <stdlib.h>
#include <string.h>

static bool try_preload_gnutls_global(const char* loader_path) {
  const char* candidates[8];
  int n = 0;
  const char* override_lib = getenv("WHALE_GNUTLS_LIB");
  if (override_lib != nullptr && override_lib[0] != '\0') {
    candidates[n++] = override_lib;
  }

  char sibling_buf[4096];
  char parent_lib_buf[4096];
  if (loader_path != nullptr && loader_path[0] != '\0') {
    const char* slash = strrchr(loader_path, '/');
    if (slash != nullptr) {
      size_t dir_len = static_cast<size_t>(slash - loader_path) + 1;
      static const char kName[] = "libgnutls.so.30";
      if (dir_len + sizeof(kName) <= sizeof(sibling_buf)) {
        memcpy(sibling_buf, loader_path, dir_len);
        memcpy(sibling_buf + dir_len, kName, sizeof(kName));
        candidates[n++] = sibling_buf;
      }
      static const char kParent[] = "../../runtime/lib/libgnutls.so.30";
      if (dir_len + sizeof(kParent) <= sizeof(parent_lib_buf)) {
        memcpy(parent_lib_buf, loader_path, dir_len);
        memcpy(parent_lib_buf + dir_len, kParent, sizeof(kParent));
        candidates[n++] = parent_lib_buf;
      }
    }
  }
  candidates[n++] = "/usr/lib/x86_64-linux-gnu/libgnutls.so.30";
  candidates[n++] = "/usr/lib/aarch64-linux-gnu/libgnutls.so.30";
  candidates[n++] = "libgnutls.so.30";

  for (int i = 0; i < n; ++i) {
    if (dlopen(candidates[i], RTLD_NOW | RTLD_GLOBAL) != nullptr) {
      return true;
    }
  }
  return false;
}

static bool resolve_sibling_provider(char* out, size_t cap, char* self_out, size_t self_cap) {
  if (self_out && self_cap > 0) self_out[0] = '\0';
  Dl_info info;
  memset(&info, 0, sizeof(info));
  bool has_self = dladdr(reinterpret_cast<const void*>(&resolve_sibling_provider), &info) != 0 &&
                  info.dli_fname != nullptr && info.dli_fname[0] != '\0';
  if (has_self && self_out && self_cap > 0) {
    size_t slen = strlen(info.dli_fname);
    if (slen + 1 <= self_cap) memcpy(self_out, info.dli_fname, slen + 1);
  }

  const char* override_path = getenv("WHALE_NODE_HOST_LIB");
  if (override_path != nullptr && override_path[0] != '\0') {
    size_t len = strlen(override_path);
    if (len + 1 > cap) return false;
    memcpy(out, override_path, len + 1);
    return true;
  }

  if (!has_self) return false;

  const char* slash = strrchr(info.dli_fname, '/');
  static const char kSibling[] = "libonebot-node-host.so";
  const size_t sibling_len = sizeof(kSibling) - 1;
  if (slash == nullptr) {
    if (sibling_len + 3 > cap) return false;
    out[0] = '.';
    out[1] = '/';
    memcpy(out + 2, kSibling, sibling_len + 1);
    return true;
  }

  size_t dir_len = static_cast<size_t>(slash - info.dli_fname) + 1;
  if (dir_len + sibling_len + 1 > cap) return false;
  memcpy(out, info.dli_fname, dir_len);
  memcpy(out + dir_len, kSibling, sibling_len + 1);
  return true;
}

NAPI_MODULE_INIT() {
#ifdef LOCAL_PROVIDER
  const int flags = RTLD_NOW | RTLD_LOCAL;
#else
  const int flags = RTLD_NOW | RTLD_GLOBAL;
#endif
  char provider_path[4096];
  char self_path[4096];
  if (!resolve_sibling_provider(provider_path, sizeof(provider_path), self_path, sizeof(self_path))) {
    napi_throw_error(env, "PROVIDER_PATH_RESOLVE_FAILED",
                     "Unable to resolve libonebot-node-host.so beside loader.node");
    return nullptr;
  }
  // 主动以 RTLD_GLOBAL 载入 libgnutls.so.30，满足腾讯 libbugly.so 缺省依赖，物理机彻底消除 LD_PRELOAD 环境变量
  bool gnutls_ok = try_preload_gnutls_global(self_path);

  // Keep the provider alive until process exit; consumers retain its addresses.
  void* provider = dlopen(provider_path, flags);
  if (provider == nullptr) {
    napi_throw_error(env, "SYNTHETIC_PROVIDER_LOAD_FAILED", dlerror());
    return nullptr;
  }
  napi_value ready;
  napi_value gnutls_val;
  if (napi_get_boolean(env, true, &ready) != napi_ok ||
      napi_set_named_property(env, exports, "providerLoaded", ready) != napi_ok ||
      napi_get_boolean(env, gnutls_ok, &gnutls_val) != napi_ok ||
      napi_set_named_property(env, exports, "gnutlsLoaded", gnutls_val) != napi_ok) {
    return nullptr;
  }
  return exports;
}
