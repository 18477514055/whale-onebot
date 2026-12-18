// Original host adapter for the independently observed Linux shell imports.
// This library must only be loaded through an entry point that validates the
// exact Node executable, configuration, source/header pins and built artifacts.
#include "node-host.h"
#include <string.h>

extern "C" __attribute__((visibility("default")))
void qq_magic_napi_register(napi_module* module) {
  napi_module_register(module);
}

// [layer: protocol] 官方 Linux QQ 主程序 /opt/QQ/qq 导出的 JS 加载清单接口（反汇编实证签名：
// int NodeContextifyContextMetrics1(char** out_list, int max_count, int max_len)）。
// wrapper.node 在 getNodeGetJsListApi() 中经 dlsym(RTLD_DEFAULT, "NodeContextifyContextMetrics1") 探测宿主：
// - out_list == nullptr 时返回已加载脚本数量；
// - max_count <= 0 或 max_len <= 0 时返回 -1；
// - 否则向 out_list[0..n-1] 写入官方 application.asar 标准入口路径（超长按官方行为截取尾段 max_len-1 字节并补 NUL）。
extern "C" __attribute__((visibility("default")))
int NodeContextifyContextMetrics1(char** out_list, int max_count, int max_len) {
  static const char* const kOfficialJsPaths[] = {
    "/opt/QQ/resources/app/application.asar/app_launcher/index.js",
    "/opt/QQ/resources/app/application.asar/app_launcher/launcher.js",
    "/opt/QQ/resources/app/application.asar/background.js",
    "/opt/QQ/resources/app/application.asar/background_ex.js",
    "/opt/QQ/resources/app/application.asar/node-plugin.background.js",
    "/opt/QQ/resources/app/application.asar/preload.js"
  };
  static const int kCount = static_cast<int>(sizeof(kOfficialJsPaths) / sizeof(kOfficialJsPaths[0]));
  if (out_list == nullptr) {
    return kCount;
  }
  if (max_count <= 0 || max_len <= 0) {
    return -1;
  }
  const int n = (kCount < max_count) ? kCount : max_count;
  const size_t cap = static_cast<size_t>(max_len - 1);
  for (int i = 0; i < n; ++i) {
    if (out_list[i] == nullptr) continue;
    const char* path = kOfficialJsPaths[i];
    const size_t slen = strlen(path);
    const char* src = (slen > cap) ? (path + (slen - cap)) : path;
    if (cap > 0) {
      strncpy(out_list[i], src, cap);
    }
    out_list[i][cap] = '\0';
  }
  return n;
}

// [layer: protocol] 官方 Linux QQ 主程序 /opt/QQ/qq 导出的性能打点符号（反汇编实证 5 参 C 接口）。
// wrapper.node 经 loadSymbolFromShell("PerfTrace") 探测，提供无副作用空实现以消除 dlsym failed PerfTrace。
extern "C" __attribute__((visibility("default")))
int PerfTrace(int /*event_type*/, const char* /*name*/, const char* /*arg3*/, int /*arg4*/, const char* /*arg5*/) {
  return 0;
}

namespace node {
__attribute__((visibility("default")))
bool IsEnvironmentStopping(v8::Isolate* isolate) {
  return onebot::nativehost::ConservativeStopping(isolate);
}
}  // namespace node
