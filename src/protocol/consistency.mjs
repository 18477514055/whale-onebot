/**
 * [layer: protocol] 第一模式（native-wrapper）上报字段自洽检查器。
 *
 * 原则（2026-12-13 Q2 拍板）：
 * - 纯观测、零侵入：绝不阻断启动、不弹窗打扰用户；
 * - 将全部核验项与偏差表结构化输出，供监测中心沉淀展示。
 */
import os from 'node:os';

function checkItem(id, name, ok, expected, actual, advice = '') {
  return {
    id,
    name,
    ok: Boolean(ok),
    expected: String(expected ?? ''),
    actual: String(actual ?? ''),
    advice: ok ? '' : advice
  };
}

/**
 * 核验一次启动上下文内上报给腾讯协议栈与 Web CGI 的字段是否相互自洽。
 */
export function auditClientConsistency({
  platform = process.platform,
  arch = process.arch,
  unameRelease = os.release(),
  platVer = '',
  clientVer = '',
  pkgVersion = '',
  appid = '',
  pkgAppid = '',
  initOsVersion = '',
  rdeliveryOsVersion = '',
  deviceOsVer = '',
  vendorOsName = '',
  bundledId = '',
  hostName = '',
  webCgiUa = ''
} = {}) {
  const isWin = platform === 'win32';
  const isArm = arch === 'arm64' || arch === 'aarch64';
  const checks = [];

  // 1. platform ↔ platVer 前缀一致
  const pv = String(platVer || '');
  const pvOk = isWin
    ? (/windows/i.test(pv) && !/linux/i.test(pv))
    : (/linux/i.test(pv) && !/windows/i.test(pv));
  checks.push(checkItem(
    'plat_ver_prefix',
    '平台与内核版本前缀自洽',
    pvOk,
    isWin ? 'Windows ...' : 'Linux ...',
    pv || '(空)',
    '确保 login.initConfig.platVer 与当前系统平台一致，避免跨系统字段矛盾。'
  ));

  // 2. 架构 ↔ 内核串 / platVer 一致（防 x86_64 报 arm64 或反向）
  const kernelCombined = `${unameRelease} ${pv}`.toLowerCase();
  const archConflict = isArm
    ? /\b(x86_64|amd64|i686)\b/.test(kernelCombined)
    : /\b(arm64|aarch64)\b/.test(kernelCombined);
  checks.push(checkItem(
    'arch_kernel_match',
    'CPU 架构与内核串自洽',
    !archConflict,
    isArm ? 'arm64/aarch64（不含 x86_64/amd64）' : 'x86_64/amd64（不含 arm64/aarch64）',
    `${arch} / ${unameRelease}`,
    '检查 PRoot --kernel-release 或 device-identity.c 的伪造内核串是否与 CPU 架构匹配。'
  ));

  // 3. clientVer / appid 与官方 package.json 一致
  const verOk = !pkgVersion || !clientVer || String(pkgVersion) === String(clientVer);
  const appidOk = !pkgAppid || !appid || String(pkgAppid) === String(appid);
  checks.push(checkItem(
    'pkg_ver_appid_match',
    'QQ 版本号与 AppID 来源自洽',
    verOk && appidOk,
    `${pkgVersion || clientVer || '?'} / ${pkgAppid || appid || '?'}`,
    `${clientVer || '?'} / ${appid || '?'}`,
    '建议直接从当前官方 QQ package.json 动态读取 version 与 appid，不要手工覆盖旧值。'
  ));

  // 4. initWithDeskTopConfig.os_version 不应混入内核编译串（#1 SMP...）且与 rdeliveryOsVersion 协调
  const initOs = String(initOsVersion || '');
  const initOsLooksLikeKernelBuild = /^#\d+\s+SMP/i.test(initOs);
  const rdelOs = String(rdeliveryOsVersion || '');
  const osConsistent = !initOsLooksLikeKernelBuild && (!rdelOs || !initOs || initOs === rdelOs || initOs.includes(rdelOs) || rdelOs.includes(initOs));
  checks.push(checkItem(
    'os_version_consistent',
    '引擎 os_version 与发行版字段自洽',
    osConsistent,
    rdelOs || '发行版可读名称（不含 #1 SMP 编译串）',
    initOs || '(空)',
    'initWithDeskTopConfig.os_version 应使用发行版名称而非 os.version() 内核编译串。'
  ));

  // 5. deviceInfo.osVer ↔ vendorOsName 不跨系统混搭
  const devCombo = `${deviceOsVer} ${vendorOsName}`.toLowerCase();
  const devCrossOs = isWin
    ? /(debian|ubuntu|fedora|arch|linux)/i.test(devCombo)
    : /windows/i.test(devCombo);
  checks.push(checkItem(
    'device_os_match',
    '设备信息 osVer 与 vendorOsName 自洽',
    !devCrossOs,
    isWin ? 'Windows 体系' : 'Linux 体系',
    `${deviceOsVer || '(空)'} / ${vendorOsName || '(空)'}`,
    '避免 Windows 与 Linux 发行版标识同时出现在 deviceInfo 中。'
  ));

  // 6. bundledId ↔ platform 一致
  const bid = String(bundledId || '');
  const bidOk = !bid || (isWin ? /win/i.test(bid) : /linux/i.test(bid));
  checks.push(checkItem(
    'bundle_id_match',
    'rdelivery bundleId 与平台自洽',
    bidOk,
    isWin ? 'com.tencent.qq.win32' : 'com.tencent.qq.linux',
    bid || '(未提供)',
    '确认 rdeliveryConfig.bundleId 与当前平台匹配。'
  ));

  // 7. Web CGI UA ↔ 平台与架构自洽（不得带 Android/Mobile）
  const ua = String(webCgiUa || '');
  const uaOk = !ua || (
    !/android|mobile|iphone/i.test(ua)
    && (isWin ? /Windows NT/i.test(ua) : /X11;\s*Linux/i.test(ua))
    && (isArm ? /(aarch64|ARM64)/i.test(ua) : /(x86_64|Win64)/i.test(ua))
  );
  checks.push(checkItem(
    'web_cgi_ua_match',
    'Web CGI User-Agent 与桌面平台/架构自洽',
    uaOk,
    isWin ? (isArm ? 'Windows ARM64 Desktop UA' : 'Windows Win64 Desktop UA') : (isArm ? 'Linux aarch64 Desktop UA' : 'Linux x86_64 Desktop UA'),
    ua ? ua.slice(0, 96) : '(未提供)',
    '桌面票据对应的 Web CGI 请求不得携带移动端或跨架构 User-Agent。'
  ));

  // 8. hostName 非空、非 localhost 且不与架构冲突
  const hn = String(hostName || '').trim();
  const hnBad = !hn
    || /^localhost(\.localdomain)?$/i.test(hn)
    || (isArm && /x86|amd64/i.test(hn))
    || (!isArm && /arm64|aarch64/i.test(hn));
  checks.push(checkItem(
    'hostname_valid',
    '主机名有效且不与架构冲突',
    !hnBad,
    '自然桌面主机名（非 localhost，不与架构矛盾）',
    hn || '(空)',
    '主机名为 localhost 或暴露异常架构标识易引发环境检测，建议在宿主机或配置中修正。'
  ));

  const mismatches = checks.filter((c) => !c.ok);
  return {
    ok: mismatches.length === 0,
    checkedAt: Date.now(),
    totalChecks: checks.length,
    mismatchCount: mismatches.length,
    checks,
    mismatches
  };
}
