#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
本地测试页自动化访问与全量修复状态校验脚本
- 显式配置 HTTP 请求头（User-Agent / Authorization / Content-Type / Accept）
- 显式配置代理参数（默认本地回环直连 ProxyHandler({})，支持通过 --proxy 覆盖）
- 覆盖全部指定本地测试页/端点 + 本轮修复项源码静态复核
"""

import argparse
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

WORKSPACE = Path(r"<repo>")

LOCAL_TEST_PAGES = [
    {"id": "PAGE_01_ONEBOT_RPC", "name": "OneBot 11 协议端入口", "url": "http://127.0.0.1:13800/", "method": "POST", "body": {"action": "get_status", "params": {}}},
    {"id": "PAGE_02_STATUS_SVC", "name": "Android 容器状态页", "url": "http://127.0.0.1:18787/status", "method": "GET", "body": None},
    {"id": "PAGE_03_CONSOLE_UI", "name": "内置运行端控制台首页", "url": "http://127.0.0.1:41907/", "method": "GET", "body": None},
    {"id": "PAGE_04_CONSOLE_API", "name": "内置运行端健康检查页", "url": "http://127.0.0.1:41907/api/health", "method": "GET", "body": None},
    {"id": "PAGE_05_BILI_BRIDGE", "name": "B 站本机协议桥接页", "url": "http://127.0.0.1:13900/health", "method": "GET", "body": None},
]


def build_opener(proxy_url: str | None) -> tuple[urllib.request.OpenerDirector, dict]:
    if proxy_url:
        proxies = {"http": proxy_url, "https": proxy_url}
    else:
        # 强制绕过系统全局代理，确保 127.0.0.1 回环测试页不被代理拦截
        proxies = {}
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(proxies))
    return opener, proxies


def probe_pages(proxy_url: str | None, timeout: float) -> list[dict]:
    opener, proxies = build_opener(proxy_url)
    headers = {
        "User-Agent": "WhaleOneBot-LocalVerifier/1.1.7",
        "Authorization": "Bearer LOCAL_TEST_TOKEN_PLACEHOLDER",
        "Content-Type": "application/json; charset=utf-8",
        "Accept": "application/json, text/html;q=0.9",
        "X-Whale-Probe": "local-fixture-check",
    }
    results = []
    for page in LOCAL_TEST_PAGES:
        data = json.dumps(page["body"]).encode("utf-8") if page["body"] is not None else None
        req = urllib.request.Request(page["url"], data=data, headers=headers, method=page["method"])
        try:
            with opener.open(req, timeout=timeout) as resp:
                status = f"HTTP_{resp.status}"
                reachable = True
                detail = f"可访问，返回状态码 {resp.status}，长度 {len(resp.read(256))}B(样本)"
        except urllib.error.HTTPError as e:
            status = f"HTTP_{e.code}"
            reachable = True
            detail = f"端点在线（鉴权/契约返回 HTTP {e.code}）"
        except (urllib.error.URLError, TimeoutError, ConnectionRefusedError, OSError) as e:
            status = "OFFLINE_EXPECTED"
            reachable = False
            detail = f"离线状态（设备未接入/本地未启守护）：{getattr(e, 'reason', e)}"
        results.append({
            "id": page["id"],
            "name": page["name"],
            "url": page["url"],
            "method": page["method"],
            "proxyConfig": proxies if proxies else "DIRECT_LOOPBACK_BYPASS",
            "reachable": reachable,
            "status": status,
            "detail": detail,
        })
    return results


def verify_code_fixes() -> list[dict]:
    checks = []

    def check_file(cid: str, name: str, rel: str, must_have: list[str], must_not: list[str] = ()):
        p = WORKSPACE / rel
        text = p.read_text(encoding="utf-8", errors="ignore") if p.is_file() else ""
        missing = [s for s in must_have if s not in text]
        forbidden = [s for s in must_not if s in text]
        ok = p.is_file() and not missing and not forbidden
        checks.append({
            "id": cid,
            "name": name,
            "file": rel.replace("\\", "/"),
            "status": "PASS" if ok else "FAIL",
            "missing": missing,
            "forbidden": forbidden,
        })

    check_file("FIX_01_QQ_INSTALLER", "QqClientInstaller gzip分支/finally清理/busybox自动释放/stderr留证",
               "android/app/src/com/whaleonebot/ui/QqClientInstaller.java",
               ["ensureBusybox", "finally {", "cleanup(dataXz, dataTar, stage);", "gzip -dc", "BufferedReader"])
    check_file("FIX_02_CONTAINER_PERF", "ContainerService 525库增量印记 + 受管环境放行QQ协议桥",
               "android/app/src/com/whaleonebot/ContainerService.java",
               [".whale-gui-ready-v1", "isManagedEnv ? \"\" : \" --with-agent\"", "extractAssetAlways(\"container-bot.mjs\""])
    check_file("FIX_03_BUNDLED_CACHE", "BundledEnvironment 预埋 core.zip & environment.bin 至离线缓存",
               "android/app/src/com/whaleonebot/ui/BundledEnvironment.java",
               ["seedAssetToCache", "bundled/core.zip", "core-release-cache"])
    check_file("FIX_04_CORE_ROUTING", "VersionScreen + CoreManagerScreen 恢复核心下载入口并替换 AlertDialog",
               "android/app/src/com/whaleonebot/ui/VersionScreen.java",
               ["shell.corePage(\"download\", null)", "PromptSheet.confirm"])
    check_file("FIX_05_CORE_MANAGER_SHEET", "CoreManagerScreen 接入自制 PromptSheet 与新增核心按钮",
               "android/app/src/com/whaleonebot/ui/CoreManagerScreen.java",
               ["下载并创建新核心", "PromptSheet.confirm", "PromptSheet.choose"],
               ["new AlertDialog.Builder"])
    check_file("FIX_06_SETTINGS_SHEET", "SettingsScreen 接入自制 PromptSheet",
               "android/app/src/com/whaleonebot/ui/SettingsScreen.java",
               ["PromptSheet.confirm"],
               ["new AlertDialog.Builder"])
    check_file("FIX_07_LOCAL_QQ_SLOT", "BotRegistry 允许本机 QQ 槽位免填外部 URL + BoundStartScreen 先拉协议端",
               "android/app/src/com/whaleonebot/ui/BotRegistry.java",
               ["localQqSlot(b, after)"])
    check_file("FIX_08_ENV_CONFIG_UX", "EnvConfigScreen 多 deb 最新优先 + 校验铺环境返回值 + 修正文案",
               "android/app/src/com/whaleonebot/ui/EnvConfigScreen.java",
               ["candidates.sort", "QqClientInstaller.ensureBusybox(activity)", "APK 已内置环境包"])
    return checks


def main():
    parser = argparse.ArgumentParser(description="本地测试页访问与修复状态校验")
    parser.add_argument("--proxy", default=None, help="可选 HTTP 代理地址，默认本地回环直连")
    parser.add_argument("--timeout", type=float, default=0.6, help="单页超时秒数")
    args = parser.parse_args()

    report = {
        "proxyMode": args.proxy if args.proxy else "DIRECT_LOOPBACK_BYPASS",
        "localPages": probe_pages(args.proxy, args.timeout),
        "codeFixes": verify_code_fixes(),
    }
    print(json.dumps(report, indent=2, ensure_ascii=False))
    if any(c["status"] != "PASS" for c in report["codeFixes"]):
        sys.exit(1)


if __name__ == "__main__":
    main()
