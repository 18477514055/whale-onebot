/**
 * [layer: environment] 保活参数契约 v2（Android 移动省电约束分支）：三档全局模式（关闭 / 有限[默认] / 全面[锁定]）+ 详细精准调配 + 上下限防呆。
 *
 * ★ 架构分叉声明（D292 / 2026-12-02 35 题对齐结论 6 / P4-6）：
 *   保活策略层按端**有意分叉**，不是遗漏：
 *   - Android 手机端：受 Doze/后台冻结/省电约束，走本模块（前台通知 + 温和唤醒 + 严格限频恢复）；
 *   - Linux / Windows PC 端：无移动省电限制，走 systemd --user / 宿主管家进程守护（见 linux/daemon/network-and-doctor.mjs）。
 *   共享跨端内核仅共享路径/锁/Schema，切勿把两套保活策略强行合并统一！
 *
 * 依据（2026-12-01 用户两轮 8 题对齐拍板）：
 *  - 全局三档模式：`off`（全面交人工）/ `limited`（默认：复用快登态 + 严格硬假死才动用克制三阶恢复）/ `full`（暂锁定不可选）；
 *  - 零风控原则：常态绝不向腾讯发主动 SSO 探活包（`probe.mode='passive'`）；本地 3s 文件心跳零网络包、零风控；
 *  - 严格硬假死判据：① 进程存活但本地文件心跳停更 ≥3 分钟；② 内核明确报 MSF 断链 + 入站静默持续 ≥3 分钟；
 *  - 克制三阶恢复：先 1 次纯安全温和唤醒（仅切前台 + startMsgSync，绝不掐网）→ 真硬冻结/进程退出才最多 1 次/24h 复用快登重拉 → 失败立刻停手弹高优告警转人工；
 *  - 老配置迁移：旧版 v1（缺少 keepaliveMode）升级后自动迁入 `limited`，保留原 `silenceThresholdMs`。
 *
 * 纯函数模块（不碰文件系统、不碰 proot），便于单测；读写由调用方负责。
 */

/**
 * 三档全局模式（Q09/Q10/Q13–Q15 已对齐）：
 *  - off（关闭）：只观测与留证，不做任何自动恢复；
 *  - limited（有限，默认）：只恢复「确切已退出」的独立组件（Agent、事件写入器）；
 *  - full（全面）：在有限之上，再对「有第二份证据的独立组件挂起」做有界恢复。
 * 三档都不自动发起 QQ 登录；免扫码登录与二维码只由用户点击触发。
 */
export const MODES = Object.freeze({
  OFF: 'off',
  LIMITED: 'limited',
  FULL: 'full',
});

/** 全面模式已开放；用户必须主动选择，旧配置不会自动升级到 full。 */
export const FULL_MODE_LOCKED = false;
export const DEFAULT_MODE = MODES.LIMITED;

/** 「有限」模式的默认参数（v2 严格标准）。 */
export const DEFAULTS = Object.freeze({
  probe: {
    // 默认被动：常态零主动发包探活（杜绝 90s 陌生人查询风控）
    mode: 'passive',
    // 仅显式切到 interval 模式时生效，下限硬夹 60s
    intervalMs: 300_000,
    // 保留字段兼容旧配置；有限模式下 MSF 断链走零发包本地计时，不主动发 SSO 包
    msfDownIntervalMs: 60_000,
  },
  judge: {
    // 严格硬假死证据 ①：MSF 明确断链持续 ≥3 分钟
    msfDownHoldMs: 180_000,
    // 严格硬假死证据 ②：入站静默持续 ≥3 分钟
    inboundSilenceMs: 180_000,
    // 入站疑似停滞长观测窗口：60 分钟（只记疑似，不触发恢复）
    inboundSuspectMs: 3_600_000,
    // 三重证据（MSF 断链持续 + 入站静默持续 + 快登可用）不可调低
    requireEvidence: 3,
  },
  relogin: {
    // 机会层硬上限：24 小时内最多 1 次复用快登重拉，不可调大
    maxPerDay: 1,
    // 两次自动快登重拉的最小冷却间隔
    cooldownMs: 86_400_000,
  },
  halfDead: {
    // 静默时间线观测结算窗口：默认 60 分钟
    outboundSilenceMs: 3_600_000,
    // 严格本地硬冻结门槛：进程存活但 bot.json 停更 ≥3 分钟（零网络包、零风控）
    heartbeatFreezeMs: 180_000,
    // 确认真假死时先执行的纯安全温和唤醒次数上限（有限默认 1 次，绝不掐网）
    maxGentleAttempts: 1,
  },
  system: {
    // 三档全局模式：off / limited（默认）/ full（锁定不可切）
    keepaliveMode: DEFAULT_MODE,
    // 兼容派生键：off => false；limited => true
    selfHealEnabled: true,
    // 容器/更新启动后自动拉起 QQ 复用快速登录态（失败即停人工态，绝不自动刷码）
    autoStartOnBoot: true,
    // 系统闹钟拉活（被杀后拉起 App/容器/Agent，若快登有效且非人工关闭则顺带拉 QQ）
    watchdogEnabled: true,
    // 每日闹钟拉活熔断次数上限
    watchdogFusePerDay: 5,
    // 网络切换自动轻同步（有限默认关闭，可在精准调配单开，绝不掐网）
    networkRecoveryWake: false,
    // 24 小时高优先级离线/假死提醒
    notifyAroundClock: true,
  },
});

export const LIMITS = Object.freeze({
  'probe.mode': { type: 'enum', values: ['passive', 'interval'] },
  'probe.intervalMs': { type: 'number', min: 60_000, max: 3_600_000 },
  'probe.msfDownIntervalMs': { type: 'number', min: 15_000, max: 600_000 },

  'judge.msfDownHoldMs': { type: 'number', min: 60_000, max: 600_000 },
  'judge.inboundSilenceMs': { type: 'number', min: 60_000, max: 3_600_000 },
  'judge.inboundSuspectMs': { type: 'number', min: 600_000, max: 21_600_000 },
  'judge.requireEvidence': { type: 'number', fixed: 3 },

  'relogin.maxPerDay': { type: 'number', fixed: 1 },
  'relogin.cooldownMs': { type: 'number', min: 3_600_000, max: 604_800_000 },

  'halfDead.outboundSilenceMs': { type: 'number', min: 600_000, max: 21_600_000 },
  'halfDead.heartbeatFreezeMs': { type: 'number', min: 30_000, max: 600_000 },
  'halfDead.maxGentleAttempts': { type: 'number', min: 1, max: 5 },

  'system.keepaliveMode': { type: 'mode' },
  'system.selfHealEnabled': { type: 'boolean' },
  'system.autoStartOnBoot': { type: 'boolean' },
  'system.watchdogEnabled': { type: 'boolean' },
  'system.watchdogFusePerDay': { type: 'number', min: 1, max: 20 },
  'system.networkRecoveryWake': { type: 'boolean' },
  'system.notifyAroundClock': { type: 'boolean' },
});

/** 给人看的元数据：供 UI 精准调配与审计展示。 */
export const DESCRIPTORS = Object.freeze([
  { key: 'system.keepaliveMode', label: '全局保活模式', hint: '关闭=只观测；有限(默认)=恢复已退出的独立组件；全面=再恢复有确证的独立组件挂起。三档都不自动登录 QQ', unit: '', def: DEFAULT_MODE },
  { key: 'system.autoStartOnBoot', label: '启动/更新后复用快登', hint: 'App 或容器启动后自动拉起 QQ 复用已有快登态；失败立刻转人工，绝不刷码', unit: '', def: true },
  { key: 'system.watchdogEnabled', label: '系统闹钟保活拉起', hint: '被系统杀后台后拉起 App/容器/Agent，快登有效且非人工关闭时顺带拉 QQ', unit: '', def: true },
  { key: 'system.watchdogFusePerDay', label: '每日闹钟拉活熔断', hint: '当天闹钟拉活超过此次数自动停手并告警，防高频重登泵', unit: '次', def: 5 },
  { key: 'system.networkRecoveryWake', label: '网络切换轻同步', hint: 'Wi-Fi/流量切换时仅发不掐网的轻同步；有限模式默认关闭', unit: '', def: false },
  { key: 'halfDead.heartbeatFreezeMs', label: '本地心跳硬冻结门槛', hint: '进程存活但本地 bot.json 停更超此时长判硬假死（零网络包、零风控）', unit: '秒', def: 180 },
  { key: 'judge.msfDownHoldMs', label: 'MSF 断链持续门槛', hint: '内核明确报长连接断开需持续这么久才计入硬假死证据 ①', unit: '秒', def: 180 },
  { key: 'judge.inboundSilenceMs', label: '入站静默证据门槛', hint: '判硬假死时要求同时至少这么久没有任何入站消息（证据 ②）', unit: '秒', def: 180 },
  { key: 'halfDead.maxGentleAttempts', label: '温和唤醒次数上限', hint: '确认硬假死时先执行的纯安全唤醒次数（仅切前台+同步，绝不掐网）', unit: '次', def: 1 },
  { key: 'relogin.cooldownMs', label: '自动快登冷却间隔', hint: '24 小时内最多 1 次复用快登重拉，失败后立即停手转人工', unit: '分钟', def: 1440 },
  { key: 'halfDead.outboundSilenceMs', label: '静默观测结算窗口', hint: '累计在线达此时长结算一次静默象限（只记录观测，不杀进程）', unit: '分钟', def: 60 },
  { key: 'judge.inboundSuspectMs', label: '入站疑似停滞窗口', hint: '超过此时长无入站仅记「疑似」，不触发重启', unit: '分钟', def: 60 },
  { key: 'probe.mode', label: '主动发包探活模式', hint: '被动(默认)=零主动发包零风控；定时=按间隔发 SSO 探活包（不推荐）', unit: '', def: 'passive' },
  { key: 'probe.intervalMs', label: '定时探活间隔', hint: '仅在显式开启「定时」探活模式时生效', unit: '秒', def: 300 },
  { key: 'probe.msfDownIntervalMs', label: 'MSF 断链探测间隔', hint: '兼容保留项（有限模式走零发包本地计时）', unit: '秒', def: 60 },
  { key: 'system.notifyAroundClock', label: '全天高优通知提醒', hint: '24 小时在快登失效/硬假死转人工时弹高优先级通知', unit: '', def: true },
  { key: 'system.selfHealEnabled', label: '兼容总开关标记', hint: '由全局保活模式自动派生（off=false / limited=true）', unit: '', def: true },
]);

/** 归一全局模式：旧版无 keepaliveMode 迁入 limited；未知值回落 limited；full 由用户显式选择。 */
export function normalizeMode(rawMode) {
  const s = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : '';
  if (!s) return { mode: DEFAULT_MODE, changed: false, reason: 'default-limited' };
  if (s === MODES.OFF || s === MODES.LIMITED || s === MODES.FULL) return { mode: s, changed: false, reason: '' };
  return { mode: DEFAULT_MODE, changed: true, reason: 'invalid-mode' };
}

/** 从完整 health-config.json 对象解析生效模式（自动将旧版 v1 迁入 limited）。 */
export function resolveKeepAliveMode(cfgFile) {
  if (!cfgFile || typeof cfgFile !== 'object') {
    return { mode: DEFAULT_MODE, migratedFromV1: false, lockedRejected: false };
  }
  const topMode = cfgFile.keepaliveMode;
  const nestedMode = cfgFile.keepalive?.system?.keepaliveMode;
  const rawMode = (typeof topMode === 'string' && topMode.trim()) ? topMode : nestedMode;
  if (!rawMode) {
    // 旧版 v1 配置无 keepaliveMode：按 2026-12-01 拍板自动迁入 limited
    return { mode: DEFAULT_MODE, migratedFromV1: true, lockedRejected: false };
  }
  const res = normalizeMode(rawMode);
  return {
    mode: res.mode,
    migratedFromV1: false,
    lockedRejected: res.reason === 'mode-locked',
  };
}

function clampNumber(v, lim, def) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return { value: def, clamped: false, reason: 'not-a-number' };
  if (lim.fixed !== undefined) {
    if (v === lim.fixed) return { value: v, clamped: false };
    return { value: lim.fixed, clamped: true, reason: 'fixed' };
  }
  if (v < lim.min) return { value: lim.min, clamped: true, reason: 'below-min' };
  if (v > lim.max) return { value: lim.max, clamped: true, reason: 'above-max' };
  return { value: v, clamped: false };
}

function getPath(obj, key) {
  return key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

function setPath(obj, key, value) {
  const parts = key.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

/**
 * 把任意（可能残缺/越界/旧版 v1/试图启用 full 的）配置归一成一定可用的生效配置。
 * 支持传入 `health-config.json` 整对象或仅传入其 `keepalive` 子对象。
 */
export function normalize(raw) {
  const config = structuredClone(DEFAULTS);
  const changes = [];
  if (!raw || typeof raw !== 'object') return { config, changes };

  // 兼容整份 health-config.json 或仅传入 keepalive 子对象
  const kaRaw = (raw.keepalive && typeof raw.keepalive === 'object') ? raw.keepalive : raw;
  const topMode = typeof raw.keepaliveMode === 'string' ? raw.keepaliveMode : undefined;

  const keys = Object.keys(LIMITS);
  for (const key of keys) {
    let incoming = getPath(kaRaw, key);
    if (key === 'system.keepaliveMode' && topMode !== undefined) incoming = topMode;
    if (incoming === undefined) continue;
    const lim = LIMITS[key];
    const def = getPath(DEFAULTS, key);

    if (lim.type === 'mode') {
      const r = normalizeMode(incoming);
      setPath(config, key, r.mode);
      if (r.changed) {
        changes.push({ key, from: incoming, to: r.mode, reason: r.reason });
      } else if (r.mode !== def) {
        changes.push({ key, from: def, to: r.mode, reason: 'user' });
      }
      continue;
    }

    if (lim.type === 'boolean') {
      if (typeof incoming !== 'boolean') {
        changes.push({ key, from: incoming, to: def, reason: 'not-boolean' });
        continue;
      }
      setPath(config, key, incoming);
      if (incoming !== def) changes.push({ key, from: def, to: incoming, reason: 'user' });
      continue;
    }

    if (lim.type === 'enum') {
      if (!lim.values.includes(incoming)) {
        changes.push({ key, from: incoming, to: def, reason: 'not-in-enum' });
        continue;
      }
      setPath(config, key, incoming);
      if (incoming !== def) changes.push({ key, from: def, to: incoming, reason: 'user' });
      continue;
    }

    const { value, clamped, reason } = clampNumber(incoming, lim, def);
    setPath(config, key, value);
    if (reason === 'not-a-number') {
      changes.push({ key, from: incoming, to: def, reason: 'not-a-number' });
    } else if (clamped) {
      changes.push({ key, from: incoming, to: value, reason });
    } else if (value !== def) {
      changes.push({ key, from: def, to: value, reason: 'user' });
    }
  }

  // 模式与兼容键严格同步：off => selfHealEnabled=false；limited/full => true
  config.system.selfHealEnabled = config.system.keepaliveMode !== MODES.OFF;
  return { config, changes };
}

/**
 * 三档动作边界（唯一真源）。返回的是「允许做什么」，不是「一定做」。
 * 任何一档都不含 QQ 登录：登录只由用户点击触发。
 */
export function componentRecoveryPlan(config) {
  const mode = valueOf(config, 'system.keepaliveMode');
  if (mode === MODES.OFF) {
    return { mode, restartExited: false, recoverHung: false, observe: true, autoLogin: false };
  }
  if (mode === MODES.FULL) {
    return { mode, restartExited: true, recoverHung: true, observe: true, autoLogin: false };
  }
  return { mode, restartExited: true, recoverHung: false, observe: true, autoLogin: false };
}

/** 某条路径的当前生效值（含默认值回落）。 */
export function valueOf(config, key) {
  const v = getPath(config ?? DEFAULTS, key);
  return v === undefined ? getPath(DEFAULTS, key) : v;
}

/** 宽容判断 MSF 状态是否在线（兼容数字 1、布尔 true 以及 '1'/'online'/'connected'/'proxy-online'）。 */
export function isMsfOnline(msfStatus) {
  if (msfStatus === undefined || msfStatus === null || msfStatus === '') return true;
  if (msfStatus === 1 || msfStatus === true) return true;
  const s = String(msfStatus).trim().toLowerCase();
  return s === '1' || s === 'online' || s === 'connected' || s === 'proxy-online';
}

/**
 * 主动发包探活决策：
 * - `off` 模式：永远不探；
 * - `limited` + `passive`（默认）：**零主动发包探活**（MSF 断链走纯本地硬假死计时，绝不向腾讯发 `get_stranger_info`）；
 * - 仅当用户在精准调配中显式切到 `probe.mode = 'interval'` 时，才按 `probe.intervalMs` 定时探活。
 */
export function triggeredProbePlan(config, { msfStatus, outboundSilenceMs } = {}) {
  const mode = valueOf(config, 'system.keepaliveMode');
  if (mode === MODES.OFF) {
    return { shouldProbe: false, intervalMs: 0, reason: 'mode-off' };
  }
  const probeMode = valueOf(config, 'probe.mode');
  if (probeMode === 'interval') {
    return { shouldProbe: true, intervalMs: valueOf(config, 'probe.intervalMs'), reason: 'interval-mode' };
  }
  // 被动模式零发包：MSF 断链由本地 judgeDisconnect 严格判定，不再借探活发 SSO 包
  if (!isMsfOnline(msfStatus)) {
    return { shouldProbe: false, intervalMs: 0, reason: 'passive-msf-local-judge' };
  }
  return { shouldProbe: false, intervalMs: 0, reason: 'passive-idle' };
}

/**
 * 严格硬假死判据（有限模式核心，零风控）：
 * 仅认两类硬事实，绝不以单次探活超时判死：
 * - A. MSF 明确断链持续 ≥ judge.msfDownHoldMs (默认 3 分钟) + 入站静默 ≥ judge.inboundSilenceMs (默认 3 分钟) + 本地快登可用；
 * - B. 本地文件心跳停更 ≥ halfDead.heartbeatFreezeMs（由 Android 外部看门狗结合 /proc 存活独立判定）。
 */
export function judgeDisconnect(config, { msfDownHoldMs, inboundSilenceMs, canQuickLogin }) {
  const need = valueOf(config, 'judge.requireEvidence');
  const ev = {
    msfDownHeld: Number(msfDownHoldMs ?? 0) >= valueOf(config, 'judge.msfDownHoldMs'),
    inboundSilent: Number(inboundSilenceMs ?? 0) >= valueOf(config, 'judge.inboundSilenceMs'),
    quickLoginUsable: canQuickLogin === true,
  };
  const got = Object.values(ev).filter(Boolean).length;
  return { dead: got >= need, evidence: ev, got, need };
}
