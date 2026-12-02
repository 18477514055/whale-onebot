// [layer: protocol] Windows 原生桥加载器（loader.node）：
// 1. 按自身目录解析同目录下的自研 onebot-node-host.dll（或 WHALE_NODE_HOST_LIB）；
// 2. 在隔离缓存目录落盘为 QQNT.dll 并预加载进当前 Node 进程，使后续 dlopen(wrapper.node)
//    解析 IMPORT QQNT.dll 时直接命中我们自研宿主（绝不加载腾讯原版 QQNT.dll，亦不向仓/包分发名为 QQNT.dll 的文件）；
// 3. 按 WHALE_QQ_DLL_DIRS / WHALE_QQ_APP_DIR / WHALE_QQ_DIR 注册依赖 DLL 搜索目录。
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <node_api.h>

#include <string>
#include <vector>

namespace {

std::wstring GetEnvW(const wchar_t* name) {
  DWORD needed = GetEnvironmentVariableW(name, nullptr, 0);
  if (needed == 0) return L"";
  std::wstring buf(needed, L'\0');
  DWORD written = GetEnvironmentVariableW(name, buf.data(), needed);
  if (written == 0) return L"";
  buf.resize(written);
  return buf;
}

std::wstring DirNameW(const std::wstring& p) {
  size_t pos = p.find_last_of(L"\\/");
  if (pos == std::wstring::npos) return L".";
  return p.substr(0, pos);
}

bool FileExistsW(const std::wstring& p) {
  DWORD attr = GetFileAttributesW(p.c_str());
  return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

bool DirExistsW(const std::wstring& p) {
  DWORD attr = GetFileAttributesW(p.c_str());
  return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) != 0;
}

void EnsureDirRecursiveW(const std::wstring& dir) {
  if (dir.empty() || DirExistsW(dir)) return;
  size_t pos = dir.find_last_of(L"\\/");
  if (pos != std::wstring::npos && pos > 2) {
    EnsureDirRecursiveW(dir.substr(0, pos));
  }
  CreateDirectoryW(dir.c_str(), nullptr);
}

bool FilesMatchMetaW(const std::wstring& a, const std::wstring& b) {
  WIN32_FILE_ATTRIBUTE_DATA da{}, db{};
  if (!GetFileAttributesExW(a.c_str(), GetFileExInfoStandard, &da)) return false;
  if (!GetFileAttributesExW(b.c_str(), GetFileExInfoStandard, &db)) return false;
  return da.nFileSizeHigh == db.nFileSizeHigh &&
         da.nFileSizeLow == db.nFileSizeLow &&
         CompareFileTime(&da.ftLastWriteTime, &db.ftLastWriteTime) == 0;
}

std::wstring ResolveHostDllSource() {
  std::wstring overridePath = GetEnvW(L"WHALE_NODE_HOST_LIB");
  if (!overridePath.empty() && FileExistsW(overridePath)) return overridePath;

  HMODULE selfMod = nullptr;
  if (!GetModuleHandleExW(
          GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
              GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
          reinterpret_cast<LPCWSTR>(&ResolveHostDllSource), &selfMod)) {
    return L"";
  }
  wchar_t modPath[4096]{};
  DWORD len = GetModuleFileNameW(selfMod, modPath, 4096);
  if (len == 0 || len >= 4096) return L"";
  std::wstring dir = DirNameW(std::wstring(modPath, len));
  std::wstring sibling = dir + L"\\onebot-node-host.dll";
  if (FileExistsW(sibling)) return sibling;
  return L"";
}

std::wstring ResolveShimDir() {
  std::wstring d = GetEnvW(L"WHALE_NATIVE_SHIM_DIR");
  if (!d.empty()) return d;
  d = GetEnvW(L"WHALE_STATE_DIR");
  if (!d.empty()) return d + L"\\native-shim";
  d = GetEnvW(L"WHALE_HOME");
  if (!d.empty()) return d + L"\\native-shim";
  wchar_t tmp[MAX_PATH]{};
  DWORD n = GetTempPathW(MAX_PATH, tmp);
  std::wstring base = (n > 0 && n < MAX_PATH) ? std::wstring(tmp, n) : L".\\";
  return base + L"whale-onebot-shim";
}

std::string WideToUtf8(const std::wstring& w) {
  if (w.empty()) return "";
  int needed = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
  if (needed <= 0) return "";
  std::string out(static_cast<size_t>(needed), '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), out.data(), needed, nullptr, nullptr);
  return out;
}

void RegisterQqDllSearchDirs(std::vector<std::wstring>* addedOut) {
  std::vector<std::wstring> cands;
  auto pushSplit = [&](const std::wstring& raw) {
    size_t start = 0;
    while (start < raw.size()) {
      size_t sep = raw.find(L';', start);
      std::wstring item = (sep == std::wstring::npos) ? raw.substr(start) : raw.substr(start, sep - start);
      if (!item.empty()) cands.push_back(item);
      if (sep == std::wstring::npos) break;
      start = sep + 1;
    }
  };
  pushSplit(GetEnvW(L"WHALE_QQ_DLL_DIRS"));
  std::wstring appDir = GetEnvW(L"WHALE_QQ_APP_DIR");
  if (!appDir.empty()) {
    cands.push_back(appDir);
    std::wstring resDir = DirNameW(appDir);
    std::wstring verDir = DirNameW(resDir);
    cands.push_back(verDir);
    std::wstring versionsDir = DirNameW(verDir);
    std::wstring rootDir = DirNameW(versionsDir);
    cands.push_back(rootDir);
  }
  std::wstring qqDir = GetEnvW(L"WHALE_QQ_DIR");
  if (!qqDir.empty()) {
    cands.push_back(qqDir);
    cands.push_back(qqDir + L"\\resources\\app");
  }
  std::wstring wrapperPath = GetEnvW(L"WHALE_WRAPPER_PATH");
  if (!wrapperPath.empty()) {
    std::wstring wDir = DirNameW(wrapperPath);
    cands.push_back(wDir);
    std::wstring verDir = DirNameW(DirNameW(wDir));
    cands.push_back(verDir);
  }

  // 同时配置 PATH 前缀与 SetDllDirectoryW/AddDllDirectory，确保 LoadLibraryExW(..., LOAD_WITH_ALTERED_SEARCH_PATH)
  // 能顺利解析 wrapper.node 位于 versions/<ver>/ 与 resources/app/ 两层的全部依赖 DLL。
  std::wstring currentPath = GetEnvW(L"PATH");
  std::wstring extraPath;
  for (const auto& d : cands) {
    if (!DirExistsW(d)) continue;
    bool dup = false;
    for (const auto& seen : *addedOut) {
      if (_wcsicmp(seen.c_str(), d.c_str()) == 0) { dup = true; break; }
    }
    if (dup) continue;
    addedOut->push_back(d);
    AddDllDirectory(d.c_str());
    if (!extraPath.empty()) extraPath += L";";
    extraPath += d;
  }
  if (!extraPath.empty()) {
    std::wstring merged = extraPath + (currentPath.empty() ? L"" : (L";" + currentPath));
    SetEnvironmentVariableW(L"PATH", merged.c_str());
  }
}

}  // namespace

NAPI_MODULE_INIT() {
  std::wstring hostSrc = ResolveHostDllSource();
  if (hostSrc.empty()) {
    napi_throw_error(env, "PROVIDER_PATH_RESOLVE_FAILED",
                     "Unable to resolve onebot-node-host.dll beside loader.node");
    return nullptr;
  }

  std::wstring shimPath;
  HMODULE existing = GetModuleHandleW(L"QQNT.dll");
  if (existing == nullptr) {
    std::wstring shimDir = ResolveShimDir();
    EnsureDirRecursiveW(shimDir);
    shimPath = shimDir + L"\\QQNT.dll";
    if (!FilesMatchMetaW(hostSrc, shimPath)) {
      if (!CopyFileW(hostSrc.c_str(), shimPath.c_str(), FALSE)) {
        // 若旧文件被其他同目录进程占用，落盘到按 PID 隔离的子目录
        std::wstring pidDir = shimDir + L"\\p-" + std::to_wstring(GetCurrentProcessId());
        EnsureDirRecursiveW(pidDir);
        shimPath = pidDir + L"\\QQNT.dll";
        if (!CopyFileW(hostSrc.c_str(), shimPath.c_str(), FALSE)) {
          napi_throw_error(env, "SHIM_COPY_FAILED",
                           "Failed to stage onebot-node-host.dll as runtime QQNT.dll shim");
          return nullptr;
        }
      }
    }
    HMODULE loaded = LoadLibraryExW(shimPath.c_str(), nullptr, LOAD_WITH_ALTERED_SEARCH_PATH);
    if (loaded == nullptr) {
      DWORD err = GetLastError();
      std::string msg = "LoadLibraryExW failed for runtime QQNT.dll shim, win32 error=" + std::to_string(err);
      napi_throw_error(env, "SYNTHETIC_PROVIDER_LOAD_FAILED", msg.c_str());
      return nullptr;
    }
  } else {
    wchar_t buf[4096]{};
    DWORD n = GetModuleFileNameW(existing, buf, 4096);
    if (n > 0 && n < 4096) shimPath.assign(buf, n);
  }

  std::vector<std::wstring> addedDirs;
  RegisterQqDllSearchDirs(&addedDirs);

  napi_value vTrue, vPlat, vShim, vCount;
  napi_get_boolean(env, true, &vTrue);
  napi_create_string_utf8(env, "win32", NAPI_AUTO_LENGTH, &vPlat);
  std::string shimUtf8 = WideToUtf8(shimPath);
  napi_create_string_utf8(env, shimUtf8.c_str(), shimUtf8.size(), &vShim);
  napi_create_uint32(env, static_cast<uint32_t>(addedDirs.size()), &vCount);

  napi_set_named_property(env, exports, "providerLoaded", vTrue);
  napi_set_named_property(env, exports, "platform", vPlat);
  napi_set_named_property(env, exports, "shimPath", vShim);
  napi_set_named_property(env, exports, "dllDirsAdded", vCount);
  return exports;
}
